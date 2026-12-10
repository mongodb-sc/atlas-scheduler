'use strict';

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

function sanitizeNodeSpecForPatch(spec, keepDiskIops) {
  if (!spec) return undefined;
  const out = cloneDeep(spec);
  // On STANDARD EBS volumes, Atlas rejects or mismatches diskIOPS when scaling tiers unless explicitly requested.
  if (!keepDiskIops && out.ebsVolumeType === 'STANDARD') {
    delete out.diskIOPS;
  }
  return out;
}

function sanitizeReplicationSpecsForPatch(specs, action) {
  return (specs || []).map(function (spec) {
    const cleanSpec = cloneDeep(spec);
    delete cleanSpec.id;
    delete cleanSpec.zoneId;
    cleanSpec.regionConfigs = (cleanSpec.regionConfigs || []).map(function (rc) {
      const cleanRc = cloneDeep(rc);
      // Strip read-only effective* specs returned by GET /clusters
      delete cleanRc.effectiveElectableSpecs;
      delete cleanRc.effectiveReadOnlySpecs;
      delete cleanRc.effectiveAnalyticsSpecs;

      if (cleanRc.electableSpecs) {
        cleanRc.electableSpecs = sanitizeNodeSpecForPatch(cleanRc.electableSpecs, action && action.diskIOPS !== undefined);
      }
      if (cleanRc.readOnlySpecs) {
        if ((cleanRc.readOnlySpecs.nodeCount || 0) === 0 && !(action && action.readOnlyNodes !== undefined)) {
          delete cleanRc.readOnlySpecs;
        } else {
          cleanRc.readOnlySpecs = sanitizeNodeSpecForPatch(cleanRc.readOnlySpecs, false);
        }
      }
      if (cleanRc.analyticsSpecs) {
        if ((cleanRc.analyticsSpecs.nodeCount || 0) === 0 && !(action && action.analyticsNodes !== undefined)) {
          delete cleanRc.analyticsSpecs;
        } else {
          cleanRc.analyticsSpecs = sanitizeNodeSpecForPatch(cleanRc.analyticsSpecs, false);
        }
      }
      return cleanRc;
    });
    return cleanSpec;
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

    for (let s = 0; s < specs.length; s++) {
      const rcs = specs[s].regionConfigs || [];
      for (let r = 0; r < rcs.length; r++) {
        const rc = rcs[r];
        if (action.regionName && rc.regionName !== action.regionName) {
          continue;
        }
        if (rc.electableSpecs) {
          if (action.instanceSize && rc.electableSpecs.instanceSize !== action.instanceSize) {
            diff['instanceSize.' + rc.regionName] = {
              before: rc.electableSpecs.instanceSize,
              after: action.instanceSize
            };
            rc.electableSpecs.instanceSize = action.instanceSize;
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
            rc.analyticsSpecs = Object.assign({}, rc.analyticsSpecs || { instanceSize: (rc.electableSpecs && rc.electableSpecs.instanceSize) || action.instanceSize }, {
              nodeCount: action.analyticsNodes
            });
            diff['analyticsNodes.' + rc.regionName] = { before: curAn, after: action.analyticsNodes };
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

    return {
      isNoOp: !changed,
      patch: patch,
      summary: 'Scale cluster' + (action.instanceSize ? ' to ' + action.instanceSize : ''),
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

module.exports = {
  buildClusterPatch,
  isDedicatedCluster,
  setDotPath,
  getDotPath
};
