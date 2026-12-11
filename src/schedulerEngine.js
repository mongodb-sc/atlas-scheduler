'use strict';

const { DEFAULT_CONFIG } = require('./constants');
const { formatLocalTimestamp } = require('./timezone');
const { parseClusterTags } = require('./tagParser');
const {
  getEvaluationWindow,
  evaluateRulesForWindow,
  resolveConflicts,
  generateUpcomingEvents
} = require('./scheduleEvaluator');
const { buildClusterPatch, isDedicatedCluster } = require('./patchBuilder');
const { validateActionAgainstPolicy, redactSecrets } = require('./securityPolicy');
const { sendWebhookNotification } = require('./notifier');

function mergeDefaults(userConfig) {
  return Object.assign({}, DEFAULT_CONFIG, userConfig || {});
}

function shouldIncludeProject(projectId, config) {
  if (Array.isArray(config.excludedProjectIds) && config.excludedProjectIds.indexOf(projectId) !== -1) {
    return false;
  }
  if (Array.isArray(config.includedProjectIds) && config.includedProjectIds.length > 0) {
    return config.includedProjectIds.indexOf(projectId) !== -1;
  }
  return true;
}

function shouldIncludeCluster(clusterName, config) {
  if (Array.isArray(config.excludedClusterNames) && config.excludedClusterNames.indexOf(clusterName) !== -1) {
    return false;
  }
  return true;
}

function classifyTierPatchError(msg) {
  const s = String(msg || '');
  if (/out_of_capacity|insufficient[_\s]capacity|\bcapacity\b|no[_\s]available[_\s]hosts/i.test(s)) {
    return 'capacity';
  }
  if (/instance[_\s]?size|invalid[_\s]tier|not[_\s]available[_\s]in|unsupported[_\s]in[_\s]region|invalid_enum_value/i.test(s)) {
    return 'invalid_tier';
  }
  return 'other';
}

function stepActionForFallback(action, step) {
  const next = Object.assign({}, action);
  if (next.tierDelta) next.tierDelta += step;
  if (next.analyticsTierDelta) next.analyticsTierDelta += step;
  return next;
}

function canFallbackRelativeScale(action, errorKind) {
  if (!action || action.type !== 'scale') return 0;
  const delta = action.tierDelta || action.analyticsTierDelta || 0;
  if (!delta) return 0;
  if (delta > 0 && (errorKind === 'capacity' || errorKind === 'invalid_tier')) {
    return 1; // Scale up: step to next higher tier on capacity or invalid tier
  }
  if (delta < 0 && errorKind === 'invalid_tier') {
    return -1; // Scale down: step to next lower tier ONLY on invalid tier (never on capacity)
  }
  return 0;
}

async function runScheduler(opts) {
  const config = mergeDefaults(opts.config);
  if (opts.dryRunOverride !== undefined) {
    config.dryRun = Boolean(opts.dryRunOverride);
  }
  const presets = opts.presets || {};
  const api = opts.api;
  const stateStore = opts.stateStore;
  const now = opts.now || new Date();
  const startedAt = new Date();
  const runId = 'run_' + startedAt.getTime() + '_' + Math.floor(Math.random() * 10000);
  const win = getEvaluationWindow(now, config.windowMinutes);
  const deadlineMs = startedAt.getTime() + (config.maxRuntimeSeconds || 240) * 1000;

  if (stateStore && typeof stateStore.ensureIndexes === 'function') {
    await stateStore.ensureIndexes();
  }

  const existingLocks = stateStore ? await stateStore.getExistingLockKeys(win.bucketKey) : [];
  const lockSet = {};
  for (let i = 0; i < existingLocks.length; i++) lockSet[existingLocks[i]] = true;

  const projects = await api.listProjects();
  const executions = [];
  const newLockKeys = [];
  const warnings = [];
  let clustersScanned = 0;
  let actionsApplied = 0;
  let dryRunCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  for (let p = 0; p < projects.length; p++) {
    if (Date.now() > deadlineMs) {
      warnings.push('Soft runtime deadline reached; remaining projects deferred');
      break;
    }
    const proj = projects[p];
    if (!shouldIncludeProject(proj.id, config)) continue;

    let clusters = [];
    try {
      clusters = await api.listClusters(proj.id);
    } catch (err) {
      errorCount += 1;
      warnings.push('Failed to list clusters for project ' + proj.name + ' (' + proj.id + '): ' + err.message);
      continue;
    }

    for (let c = 0; c < clusters.length; c++) {
      const cluster = clusters[c];
      if (!shouldIncludeCluster(cluster.name, config)) continue;
      clustersScanned += 1;

      const parsed = parseClusterTags(cluster.tags, presets);
      for (let w = 0; w < parsed.warnings.length; w++) {
        warnings.push(proj.name + '/' + cluster.name + ': ' + parsed.warnings[w]);
      }
      if (!parsed.enabled || parsed.rules.length === 0) continue;

      const matched = evaluateRulesForWindow(parsed.rules, win, parsed.timezone);
      if (matched.length === 0) continue;

      const resolved = resolveConflicts(matched);
      const effectiveDryRun = parsed.dryRun !== null ? parsed.dryRun : Boolean(config.dryRun);

      for (let r = 0; r < resolved.length; r++) {
        const rule = resolved[r];
        const lockKey = proj.id + ':' + cluster.name + ':' + rule.name + ':' + win.bucketKey;
        if (lockSet[lockKey]) {
          skippedCount += 1;
          continue;
        }

        const execRecord = {
          runId: runId,
          timestamp: new Date(),
          bucketKey: win.bucketKey,
          projectId: proj.id,
          projectName: proj.name,
          clusterName: cluster.name,
          ruleName: rule.name,
          source: rule.source,
          scheduleType: rule.schedule.type === 'ONCE' ? 'one-time' : 'recurring',
          status: 'skipped'
        };

        // Guardrails
        if (!isDedicatedCluster(cluster)) {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Shared/Free/Flex cluster not supported for dedicated mutations';
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }
        if (cluster.stateName && cluster.stateName !== 'IDLE') {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Cluster state is ' + cluster.stateName + ' (expected IDLE)';
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }
        if (cluster.paused && rule.action.type !== 'resume' && rule.action.type !== 'pause') {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Cluster is paused; resume cluster before scaling or patching';
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }

        const policy = validateActionAgainstPolicy(rule.action, config, cluster);
        if (!policy.allowed) {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Blocked by security policy: ' + policy.reason;
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }

        const built = buildClusterPatch(cluster, rule.action);
        execRecord.actionSummary = built.summary;
        execRecord.patchPayload = redactSecrets(built.patch);
        execRecord.diff = redactSecrets(built.diff);

        if (built.isNoOp) {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'No-op: cluster already in desired state';
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }

        if (effectiveDryRun) {
          execRecord.status = 'dry_run';
          dryRunCount += 1;
          executions.push(execRecord);
          continue;
        }

        try {
          let activeAction = rule.action;
          let activeBuilt = built;
          const fallbackAttempts = [];
          const maxAttempts = 15;

          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              await api.patchCluster(proj.id, cluster.name, activeBuilt.patch);
              execRecord.actionSummary = activeBuilt.summary;
              execRecord.patchPayload = redactSecrets(activeBuilt.patch);
              execRecord.diff = redactSecrets(activeBuilt.diff);
              if (fallbackAttempts.length > 0) execRecord.fallbackAttempts = fallbackAttempts;
              execRecord.status = 'applied';
              actionsApplied += 1;
              newLockKeys.push(lockKey);
              lockSet[lockKey] = true;
              break;
            } catch (err) {
              const errKind = classifyTierPatchError(err.message);
              const stepDir = canFallbackRelativeScale(activeAction, errKind);
              if (!stepDir) {
                if (fallbackAttempts.length > 0) execRecord.fallbackAttempts = fallbackAttempts;
                throw err;
              }
              fallbackAttempts.push({
                summary: activeBuilt.summary,
                reason: errKind,
                error: err.message
              });
              const nextAction = stepActionForFallback(activeAction, stepDir);
              const nextPolicy = validateActionAgainstPolicy(nextAction, config, cluster);
              if (!nextPolicy.allowed) {
                execRecord.fallbackAttempts = fallbackAttempts;
                throw new Error(err.message + ' (fallback stopped by policy: ' + nextPolicy.reason + ')');
              }
              const nextBuilt = buildClusterPatch(cluster, nextAction);
              if (nextBuilt.isNoOp || JSON.stringify(nextBuilt.patch) === JSON.stringify(activeBuilt.patch)) {
                execRecord.fallbackAttempts = fallbackAttempts;
                throw new Error(err.message + ' (no further tier available on ladder)');
              }
              activeAction = nextAction;
              activeBuilt = nextBuilt;
            }
          }
        } catch (err) {
          execRecord.status = 'error';
          execRecord.errorMessage = err.message;
          errorCount += 1;
        }
        executions.push(execRecord);
      }
    }
  }

  const finishedAt = new Date();
  const runSummary = {
    runId: runId,
    startedAt: startedAt,
    finishedAt: finishedAt,
    windowStart: win.windowStart,
    windowEnd: win.windowEnd,
    bucketKey: win.bucketKey,
    dryRun: Boolean(config.dryRun),
    clustersScanned: clustersScanned,
    actionsApplied: actionsApplied,
    dryRunCount: dryRunCount,
    skippedCount: skippedCount,
    warningCount: warnings.length,
    errorCount: errorCount
  };

  if (stateStore) {
    await stateStore.recordLockKeys(newLockKeys, win.bucketKey);
    await stateStore.insertExecutions(executions);
    await stateStore.insertRun(runSummary);
  }

  if (opts.webhookUrl) {
    try {
      await sendWebhookNotification({
        webhookUrl: opts.webhookUrl,
        webhookMode: config.webhookMode,
        summary: runSummary,
        http: opts.http
      });
    } catch (e) {
      warnings.push('Webhook notification failed: ' + e.message);
    }
  }

  return Object.assign({}, runSummary, { warnings: warnings });
}

async function previewUpcomingEvents(opts) {
  const config = mergeDefaults(opts.config);
  const presets = opts.presets || {};
  const api = opts.api;
  const now = opts.now || new Date();
  const days = Math.min(Math.max(opts.days || 7, 1), 90);
  const outputTz = opts.outputTimezone || 'UTC';
  const includeDiff = opts.includeDiff !== false;
  const filterProjectIds = Array.isArray(opts.projectIds) && opts.projectIds.length > 0 ? opts.projectIds : null;
  const filterClusterNames = Array.isArray(opts.clusterNames) && opts.clusterNames.length > 0 ? opts.clusterNames : null;

  const projects = await api.listProjects();
  let clustersScanned = 0;
  let clustersWithSchedules = 0;
  const allEvents = [];
  const allWarnings = [];

  for (let p = 0; p < projects.length; p++) {
    const proj = projects[p];
    if (!shouldIncludeProject(proj.id, config)) continue;
    if (filterProjectIds && filterProjectIds.indexOf(proj.id) === -1) continue;

    const clusters = await api.listClusters(proj.id);
    for (let c = 0; c < clusters.length; c++) {
      const cluster = clusters[c];
      if (!shouldIncludeCluster(cluster.name, config)) continue;
      if (filterClusterNames && filterClusterNames.indexOf(cluster.name) === -1) continue;
      clustersScanned += 1;

      const parsed = parseClusterTags(cluster.tags, presets);
      for (let w = 0; w < parsed.warnings.length; w++) {
        allWarnings.push({ project: proj.name, cluster: cluster.name, message: parsed.warnings[w] });
      }
      if (!parsed.enabled || parsed.rules.length === 0) continue;
      clustersWithSchedules += 1;

      const upcoming = generateUpcomingEvents(parsed.rules, now, days, parsed.timezone);
      for (let u = 0; u < upcoming.length; u++) {
        const ev = upcoming[u];
        const built = buildClusterPatch(cluster, ev.rule.action);
        const policy = validateActionAgainstPolicy(ev.rule.action, config, cluster);
        const evWarnings = [];

        if (!policy.allowed) evWarnings.push('Security policy would block: ' + policy.reason);
        if (!isDedicatedCluster(cluster)) evWarnings.push('Shared/Free/Flex cluster cannot be mutated');
        if (cluster.paused && ev.rule.action.type !== 'resume' && ev.rule.action.type !== 'pause') {
          evWarnings.push('Cluster is currently paused; ensure a resume runs before this event');
        }

        const entry = {
          timestampUtc: ev.timestampUtc.toISOString(),
          timestampLocal: formatLocalTimestamp(ev.timestampUtc, outputTz),
          projectId: proj.id,
          projectName: proj.name,
          clusterName: cluster.name,
          ruleName: ev.rule.name,
          source: ev.rule.source,
          scheduleType: ev.scheduleType,
          actionSummary: built.summary,
          isCurrentlyNoOp: built.isNoOp,
          warnings: evWarnings
        };
        if (includeDiff) {
          entry.diff = redactSecrets(built.diff);
        }
        allEvents.push(entry);
      }
    }
  }

  allEvents.sort(function (a, b) {
    return a.timestampUtc < b.timestampUtc ? -1 : (a.timestampUtc > b.timestampUtc ? 1 : 0);
  });

  return {
    summary: {
      generatedAt: now.toISOString(),
      windowStart: now.toISOString(),
      windowEnd: new Date(now.getTime() + days * 86400000).toISOString(),
      days: days,
      clustersScanned: clustersScanned,
      clustersWithSchedules: clustersWithSchedules,
      upcomingEventsCount: allEvents.length,
      warningCount: allWarnings.length
    },
    events: allEvents,
    warnings: allWarnings
  };
}

async function getAuditHistory(opts) {
  return opts.stateStore.queryAuditHistory(opts || {});
}

module.exports = {
  runScheduler: runScheduler,
  previewUpcomingEvents: previewUpcomingEvents,
  getAuditHistory: getAuditHistory
};
