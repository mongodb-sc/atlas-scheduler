'use strict';

const { stepInstanceTier, stepSearchTier } = require('./constants');

function cloneDeep(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function isDedicatedCluster(cluster) {
  if (!cluster || !Array.isArray(cluster.replicationSpecs) || cluster.replicationSpecs.length === 0) {
    return false;
  }
  const firstSpec = cluster.replicationSpecs[0];
  const firstRc = firstSpec && Array.isArray(firstSpec.regionConfigs) && firstSpec.regionConfigs[0];
  if (!firstRc) return false;
  if (firstRc.providerName === 'TENANT' || firstRc.providerName === 'FLEX') {
    return false;
  }
  const size = firstRc.electableSpecs && firstRc.electableSpecs.instanceSize;
  if (size === 'M0' || size === 'M2' || size === 'M5' || size === 'FLEX') {
    return false;
  }
  return true;
}

function setDotPath(target, dotPath, value) {
  const parts = dotPath.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object') {
      cur[k] = {};
    }
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function getDotPath(obj, dotPath) {
  const parts = dotPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

// Atlas PATCH is partial at the field level, but it rejects GET-shaped specs (effective*, zoneId,
// diskIOPS/diskSizeGB/ebsVolumeType on tier changes, 0-node specs). Send only what the action changes.
function minimalElectableSpec(spec, action) {
  const out = { instanceSize: spec.instanceSize };
  if (spec.nodeCount !== undefined) out.nodeCount = spec.nodeCount;
  if (action && action.diskIOPS !== undefined && spec.diskIOPS !== undefined) out.diskIOPS = action.diskIOPS;
  return out;
}

function sanitizeReplicationSpecsForPatch(specs, action) {
  const wantsAnalytics = Boolean(action && action.analyticsNodes !== undefined);
  const wantsReadOnly = Boolean(action && action.readOnlyNodes !== undefined);
  return (specs || []).map(function (spec) {
    const regionConfigs = (spec.regionConfigs || []).map(function (rc) {
      const out = { providerName: rc.providerName, regionName: rc.regionName };
      if (rc.priority !== undefined) out.priority = rc.priority;
      if (rc.electableSpecs) out.electableSpecs = minimalElectableSpec(rc.electableSpecs, action);

      const roNodes = (rc.readOnlySpecs && rc.readOnlySpecs.nodeCount) || 0;
      if (rc.readOnlySpecs && (roNodes > 0 || wantsReadOnly)) {
        out.readOnlySpecs = minimalElectableSpec(rc.readOnlySpecs, action);
      }
      const anNodes = (rc.analyticsSpecs && rc.analyticsSpecs.nodeCount) || 0;
      if (rc.analyticsSpecs && (anNodes > 0 || wantsAnalytics)) {
        out.analyticsSpecs = minimalElectableSpec(rc.analyticsSpecs, action);
      }
      // Auto-scaling is only re-sent when the action explicitly changes it.
      if (action && action.autoScaling && rc.autoScaling) out.autoScaling = cloneDeep(rc.autoScaling);
      if (action && action.autoScaling && rc.analyticsAutoScaling) out.analyticsAutoScaling = cloneDeep(rc.analyticsAutoScaling);
      return out;
    });
    return { regionConfigs: regionConfigs };
  });
}

function buildClusterPatch(cluster, action) {
  if (action.type === 'pause') {
    const isNoOp = Boolean(cluster.paused) === true;
    return {
      isNoOp: isNoOp,
      patch: { paused: true },
      summary: 'Pause cluster',
      diff: { paused: { before: Boolean(cluster.paused), after: true } }
    };
  }

  if (action.type === 'resume') {
    const isNoOp = Boolean(cluster.paused) === false;
    return {
      isNoOp: isNoOp,
      patch: { paused: false },
      summary: 'Resume cluster',
      diff: { paused: { before: Boolean(cluster.paused), after: false } }
    };
  }

  if (action.type === 'scale') {
    const patch = {};
    const diff = {};
    let changed = false;

    if (action.diskSizeGB !== undefined && cluster.diskSizeGB !== action.diskSizeGB) {
      patch.diskSizeGB = action.diskSizeGB;
      diff.diskSizeGB = { before: cluster.diskSizeGB, after: action.diskSizeGB };
      changed = true;
    }

    const specs = cloneDeep(cluster.replicationSpecs || []);
    let specsChanged = false;
    let resolvedElectableTarget = action.instanceSize || null;
    let resolvedAnalyticsTarget = action.analyticsInstanceSize || null;

    for (let s = 0; s < specs.length; s++) {
      const rcs = specs[s].regionConfigs || [];
      for (let r = 0; r < rcs.length; r++) {
        const rc = rcs[r];
        if (action.regionName && rc.regionName !== action.regionName) {
          continue;
        }
        if (rc.electableSpecs) {
          const targetSize = action.instanceSize ||
            (action.tierDelta ? stepInstanceTier(rc.electableSpecs.instanceSize, action.tierDelta) : null);
          if (targetSize) resolvedElectableTarget = targetSize;
          if (targetSize && rc.electableSpecs.instanceSize !== targetSize) {
            diff['instanceSize.' + rc.regionName] = {
              before: rc.electableSpecs.instanceSize,
              after: targetSize
            };
            rc.electableSpecs.instanceSize = targetSize;
            specsChanged = true;
          }
          if (action.electableNodes !== undefined && rc.electableSpecs.nodeCount !== action.electableNodes) {
            diff['electableNodes.' + rc.regionName] = {
              before: rc.electableSpecs.nodeCount,
              after: action.electableNodes
            };
            rc.electableSpecs.nodeCount = action.electableNodes;
            specsChanged = true;
          }
          if (action.diskIOPS !== undefined && rc.electableSpecs.diskIOPS !== action.diskIOPS) {
            diff['diskIOPS.' + rc.regionName] = {
              before: rc.electableSpecs.diskIOPS,
              after: action.diskIOPS
            };
            rc.electableSpecs.diskIOPS = action.diskIOPS;
            specsChanged = true;
          }
        }
        if (action.readOnlyNodes !== undefined) {
          const curRo = (rc.readOnlySpecs && rc.readOnlySpecs.nodeCount) || 0;
          if (curRo !== action.readOnlyNodes) {
            rc.readOnlySpecs = Object.assign({}, rc.readOnlySpecs || { instanceSize: (rc.electableSpecs && rc.electableSpecs.instanceSize) || action.instanceSize }, {
              nodeCount: action.readOnlyNodes
            });
            diff['readOnlyNodes.' + rc.regionName] = { before: curRo, after: action.readOnlyNodes };
            specsChanged = true;
          }
        }
        if (action.analyticsNodes !== undefined) {
          const curAn = (rc.analyticsSpecs && rc.analyticsSpecs.nodeCount) || 0;
          if (curAn !== action.analyticsNodes) {
            rc.analyticsSpecs = Object.assign({}, rc.analyticsSpecs || { instanceSize: action.analyticsInstanceSize || (rc.electableSpecs && rc.electableSpecs.instanceSize) || action.instanceSize }, {
              nodeCount: action.analyticsNodes
            });
            diff['analyticsNodes.' + rc.regionName] = { before: curAn, after: action.analyticsNodes };
            specsChanged = true;
          }
        }
        if ((action.analyticsInstanceSize || action.analyticsTierDelta) && rc.analyticsSpecs && (rc.analyticsSpecs.nodeCount || 0) > 0) {
          const targetAnSize = action.analyticsInstanceSize ||
            (action.analyticsTierDelta ? stepInstanceTier(rc.analyticsSpecs.instanceSize, action.analyticsTierDelta) : null);
          if (targetAnSize) resolvedAnalyticsTarget = targetAnSize;
          if (targetAnSize && rc.analyticsSpecs.instanceSize !== targetAnSize) {
            diff['analyticsInstanceSize.' + rc.regionName] = {
              before: rc.analyticsSpecs.instanceSize,
              after: targetAnSize
            };
            rc.analyticsSpecs.instanceSize = targetAnSize;
            specsChanged = true;
          }
        }
        if (action.autoScaling) {
          rc.autoScaling = rc.autoScaling || {};
          rc.autoScaling.compute = rc.autoScaling.compute || {};
          const curEnabled = Boolean(rc.autoScaling.compute.enabled);
          if (action.autoScaling.enabled === false) {
            if (curEnabled !== false) {
              rc.autoScaling.compute.enabled = false;
              rc.autoScaling.compute.scaleDownEnabled = false;
              delete rc.autoScaling.compute.minInstanceSize;
              delete rc.autoScaling.compute.maxInstanceSize;
              diff['autoScaling.' + rc.regionName] = { before: curEnabled, after: false };
              specsChanged = true;
            }
          } else {
            const same =
              curEnabled === true &&
              rc.autoScaling.compute.minInstanceSize === action.autoScaling.minInstanceSize &&
              rc.autoScaling.compute.maxInstanceSize === action.autoScaling.maxInstanceSize;
            if (!same) {
              rc.autoScaling.compute.enabled = true;
              rc.autoScaling.compute.scaleDownEnabled = true;
              rc.autoScaling.compute.minInstanceSize = action.autoScaling.minInstanceSize;
              rc.autoScaling.compute.maxInstanceSize = action.autoScaling.maxInstanceSize;
              diff['autoScaling.' + rc.regionName] = {
                before: curEnabled,
                after: action.autoScaling.minInstanceSize + '-' + action.autoScaling.maxInstanceSize
              };
              specsChanged = true;
            }
          }
        }
      }
    }

    if (specsChanged) {
      patch.replicationSpecs = sanitizeReplicationSpecsForPatch(specs, action);
      changed = true;
    }

    const summaryParts = [];
    if (resolvedElectableTarget) summaryParts.push('cluster to ' + resolvedElectableTarget);
    if (resolvedAnalyticsTarget) summaryParts.push('analytics tier to ' + resolvedAnalyticsTarget);
    const summary = summaryParts.length > 0 ? 'Scale ' + summaryParts.join(', ') : 'Scale cluster';

    return {
      isNoOp: !changed,
      patch: patch,
      summary: summary,
      diff: diff
    };
  }

  if (action.type === 'patch') {
    const patch = {};
    const diff = {};
    let changed = false;
    const keys = Object.keys(action.fields || {});
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const desired = action.fields[k];
      const current = getDotPath(cluster, k);
      if (current !== desired) {
        setDotPath(patch, k, desired);
        diff[k] = { before: current, after: desired };
        changed = true;
      }
    }
    return {
      isNoOp: !changed,
      patch: patch,
      summary: 'Patch cluster parameters (' + keys.join(', ') + ')',
      diff: diff
    };
  }

  if (action.type === 'preset') {
    const payload = cloneDeep(action.payload || {});
    return {
      isNoOp: Object.keys(payload).length === 0,
      patch: payload,
      summary: 'Apply preset "' + action.presetName + '"',
      diff: payload
    };
  }

  return { isNoOp: true, patch: {}, summary: 'No-op', diff: {} };
}

function buildSearchDeploymentPatch(deployment, action) {
  const existingSpecs = (deployment && Array.isArray(deployment.specs)) ? deployment.specs : [];
  if (existingSpecs.length === 0) {
    return { isNoOp: true, patch: {}, summary: 'No search deployment found', diff: {} };
  }
  const nextSpecs = cloneDeep(existingSpecs).map(function (s) {
    return { instanceSize: s.instanceSize, nodeCount: s.nodeCount };
  });
  const diff = {};
  let changed = false;
  let resolvedTarget = action.searchInstanceSize || null;

  for (let i = 0; i < nextSpecs.length; i++) {
    const sp = nextSpecs[i];
    const targetSize = action.searchInstanceSize ||
      (action.searchTierDelta ? stepSearchTier(sp.instanceSize, action.searchTierDelta) : null);
    if (targetSize) resolvedTarget = targetSize;
    if (targetSize && sp.instanceSize !== targetSize) {
      diff['search.instanceSize[' + i + ']'] = { before: sp.instanceSize, after: targetSize };
      sp.instanceSize = targetSize;
      changed = true;
    }
    if (action.searchNodes !== undefined && sp.nodeCount !== action.searchNodes) {
      diff['search.nodeCount[' + i + ']'] = { before: sp.nodeCount, after: action.searchNodes };
      sp.nodeCount = action.searchNodes;
      changed = true;
    }
  }

  const parts = [];
  if (resolvedTarget) parts.push('search tier to ' + resolvedTarget);
  if (action.searchNodes !== undefined) parts.push('search nodes to ' + action.searchNodes);
  return {
    isNoOp: !changed,
    patch: changed ? { specs: nextSpecs } : {},
    summary: parts.length > 0 ? 'Scale ' + parts.join(', ') : 'Scale search nodes',
    diff: diff
  };
}

module.exports = {
  buildClusterPatch,
  buildSearchDeploymentPatch,
  isDedicatedCluster,
  setDotPath,
  getDotPath
};
