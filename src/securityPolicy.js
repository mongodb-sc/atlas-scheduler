'use strict';

const { INSTANCE_TIER_ORDER } = require('./constants');

const SENSITIVE_KEY_RE = /(secret|password|token|authorization|private|apikey|api_key|webhook)/i;

function tierRank(tier) {
  if (!tier) return -1;
  const base = String(tier).toUpperCase().replace(/_NVME$/, '');
  return INSTANCE_TIER_ORDER.indexOf(base);
}

function isProtectedCluster(cluster, config) {
  const protectedTags = (config && config.protectedTags) || [];
  const tags = (cluster && cluster.tags) || [];
  for (let i = 0; i < protectedTags.length; i++) {
    const pt = protectedTags[i];
    for (let j = 0; j < tags.length; j++) {
      if (
        tags[j] &&
        String(tags[j].key).toLowerCase() === String(pt.key).toLowerCase() &&
        String(tags[j].value).toLowerCase() === String(pt.value).toLowerCase()
      ) {
        return true;
      }
    }
  }
  return false;
}

function validateActionAgainstPolicy(action, config, cluster) {
  const cfg = config || {};

  // Protected cluster check
  if (cluster && isProtectedCluster(cluster, cfg)) {
    const mode = cfg.protectedTagMode || 'block_pause';
    if (mode === 'block_all') {
      return { allowed: false, reason: 'Cluster matches protectedTags (protectedTagMode=block_all)' };
    }
    if (mode === 'block_pause' && action.type === 'pause') {
      return { allowed: false, reason: 'Pause blocked on protected cluster (protectedTagMode=block_pause)' };
    }
  }

  // Spend caps on scale
  if (action.type === 'scale') {
    if (action.instanceSize && cfg.maxInstanceSize) {
      const targetRank = tierRank(action.instanceSize);
      const maxRank = tierRank(cfg.maxInstanceSize);
      if (targetRank !== -1 && maxRank !== -1 && targetRank > maxRank) {
        return {
          allowed: false,
          reason: 'Requested instanceSize "' + action.instanceSize + '" exceeds maxInstanceSize "' + cfg.maxInstanceSize + '"'
        };
      }
    }
    if (action.autoScaling && action.autoScaling.maxInstanceSize && cfg.maxInstanceSize) {
      const autoMax = tierRank(action.autoScaling.maxInstanceSize);
      const maxRank = tierRank(cfg.maxInstanceSize);
      if (autoMax !== -1 && maxRank !== -1 && autoMax > maxRank) {
        return {
          allowed: false,
          reason: 'Requested autoscale max "' + action.autoScaling.maxInstanceSize + '" exceeds maxInstanceSize "' + cfg.maxInstanceSize + '"'
        };
      }
    }
    if (action.diskSizeGB !== undefined && cfg.maxDiskSizeGB && action.diskSizeGB > cfg.maxDiskSizeGB) {
      return {
        allowed: false,
        reason: 'Requested diskSizeGB ' + action.diskSizeGB + ' exceeds maxDiskSizeGB ' + cfg.maxDiskSizeGB
      };
    }
  }

  // Patch field security policy
  if (action.type === 'patch') {
    const blocked = cfg.blockedPatchPaths || [];
    const fields = action.fields || {};
    const keys = Object.keys(fields);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      for (let b = 0; b < blocked.length; b++) {
        if (k === blocked[b] || k.indexOf(blocked[b] + '.') === 0) {
          return { allowed: false, reason: 'Patch path "' + k + '" is blocked by security policy' };
        }
      }
      if (cfg.blockDisablingBackups !== false) {
        if ((k === 'backupEnabled' || k === 'pitEnabled') && fields[k] === false) {
          return { allowed: false, reason: 'Disabling "' + k + '" via tags is blocked by security policy' };
        }
      }
    }
  }

  return { allowed: true };
}

function redactSecrets(input) {
  if (input == null) return input;
  if (typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    return input.map(redactSecrets);
  }
  const out = {};
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSecrets(input[k]);
    }
  }
  return out;
}

module.exports = {
  isProtectedCluster,
  validateActionAgainstPolicy,
  redactSecrets
};
