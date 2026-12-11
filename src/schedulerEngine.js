'use strict';

const { DEFAULT_CONFIG, stepInstanceTier, stepSearchTier } = require('./constants');
const { formatLocalTimestamp, localToUtcDate, utcToLocalParts } = require('./timezone');
const { parseClusterTags } = require('./tagParser');
const {
  getEvaluationWindow,
  getCatchUpWindow,
  getCatchUpBucketKeys,
  evaluateRulesForWindow,
  resolveConflicts,
  generateUpcomingEvents
} = require('./scheduleEvaluator');
const { buildClusterPatch, buildSearchDeploymentPatch, isDedicatedCluster } = require('./patchBuilder');
const { validateActionAgainstPolicy, redactSecrets } = require('./securityPolicy');
const { sendWebhookNotification, sendDailyDigestNotification, sendClientSecretExpiryReminder, buildClientSecretExpiryReminder } = require('./notifier');

function mergeDefaults(userConfig) {
  return Object.assign({}, DEFAULT_CONFIG, userConfig || {});
}

function getDailyDigestTarget(win, config) {
  if (!config || config.dailyDigestEnabled === false) return null;
  const tz = config.defaultTimezone || 'UTC';
  const hour = typeof config.dailyDigestHour === 'number' ? config.dailyDigestHour : 9;
  const local = utcToLocalParts(win.windowStart, tz);
  const targetUtc = localToUtcDate(
    { year: local.year, month: local.month, day: local.day, hour: hour, minute: 0 },
    tz
  );
  if (!targetUtc) return null;
  const tMs = targetUtc.getTime();
  if (tMs >= win.windowStart.getTime() && tMs < win.windowEnd.getTime()) {
    const pad2 = function (n) { return n < 10 ? '0' + n : String(n); };
    const dateKey = local.year + '-' + pad2(local.month) + '-' + pad2(local.day);
    return {
      dateKey: dateKey,
      timezone: tz,
      lockKey: 'daily_digest:' + dateKey
    };
  }
  return null;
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

function resolveSnoozeUntilDate(parsed) {
  if (!parsed || !parsed.snoozeUntil) return null;
  const s = parsed.snoozeUntil;
  return localToUtcDate(
    { year: s.year, month: s.month, day: s.day, hour: s.hour, minute: s.minute },
    s.timezone || parsed.timezone || 'UTC'
  );
}

function findActiveBlackout(nowDate, config) {
  const list = (config && Array.isArray(config.blackoutWindows)) ? config.blackoutWindows : [];
  const t = nowDate.getTime();
  for (let i = 0; i < list.length; i++) {
    const bw = list[i];
    if (!bw || !bw.start || !bw.end) continue;
    const startMs = new Date(bw.start).getTime();
    const endMs = new Date(bw.end).getTime();
    if (!isNaN(startMs) && !isNaN(endMs) && t >= startMs && t < endMs) {
      return bw;
    }
  }
  return null;
}

function isSearchScaleAction(action) {
  return Boolean(action && action.type === 'scale' && (action.searchInstanceSize || action.searchTierDelta || action.searchNodes !== undefined));
}

function findExpiredOnceTagKeys(parsed, windowStart) {
  const expired = [];
  const startMs = windowStart.getTime();
  for (let i = 0; i < parsed.rules.length; i++) {
    const r = parsed.rules[i];
    if (!r.tagKey || r.isPreset || !r.schedule || r.schedule.type !== 'ONCE') continue;
    const s = r.schedule;
    const targetUtc = localToUtcDate(
      { year: s.year, month: s.month, day: s.day, hour: s.hour, minute: s.minute },
      s.timezone || parsed.timezone || 'UTC'
    );
    if (targetUtc && targetUtc.getTime() < startMs) {
      expired.push(r.tagKey);
    }
  }
  return expired;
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

function getScaleDirection(action, cluster) {
  if (!action || action.type !== 'scale') return 0;
  if (action.tierDelta) return action.tierDelta > 0 ? 1 : -1;
  if (action.analyticsTierDelta) return action.analyticsTierDelta > 0 ? 1 : -1;

  // Explicit tier: compare requested tier against cluster's current tier
  const specs = (cluster && cluster.replicationSpecs) || [];
  for (let s = 0; s < specs.length; s++) {
    const rcs = specs[s].regionConfigs || [];
    for (let r = 0; r < rcs.length; r++) {
      const rc = rcs[r];
      if (action.regionName && rc.regionName !== action.regionName) continue;
      if (action.instanceSize && rc.electableSpecs && rc.electableSpecs.instanceSize) {
        const cur = rc.electableSpecs.instanceSize;
        if (cur !== action.instanceSize) {
          const up = stepInstanceTier(cur, 1);
          // Compare via ladder order
          let probe = cur;
          for (let k = 1; k <= 20; k++) {
            const next = stepInstanceTier(cur, k);
            if (next === action.instanceSize) return 1;
            if (next === probe) break;
            probe = next;
          }
          return up ? -1 : 0;
        }
      }
      if (action.analyticsInstanceSize && rc.analyticsSpecs && (rc.analyticsSpecs.nodeCount || 0) > 0 && rc.analyticsSpecs.instanceSize) {
        const cur = rc.analyticsSpecs.instanceSize;
        if (cur !== action.analyticsInstanceSize) {
          let probe = cur;
          for (let k = 1; k <= 20; k++) {
            const next = stepInstanceTier(cur, k);
            if (next === action.analyticsInstanceSize) return 1;
            if (next === probe) break;
            probe = next;
          }
          return -1;
        }
      }
    }
  }
  return 0;
}

function stepActionForFallback(action, step) {
  const next = Object.assign({}, action);
  if (next.tierDelta) {
    next.tierDelta += step;
  } else if (next.instanceSize) {
    const stepped = stepInstanceTier(next.instanceSize, step);
    if (stepped) next.instanceSize = stepped;
  }
  if (next.analyticsTierDelta) {
    next.analyticsTierDelta += step;
  } else if (next.analyticsInstanceSize) {
    const stepped = stepInstanceTier(next.analyticsInstanceSize, step);
    if (stepped) next.analyticsInstanceSize = stepped;
  }
  if (next.searchTierDelta) {
    next.searchTierDelta += step;
  } else if (next.searchInstanceSize) {
    const stepped = stepSearchTier(next.searchInstanceSize, step);
    if (stepped) next.searchInstanceSize = stepped;
  }
  return next;
}

function getFallbackStepDirection(scaleDirection, errorKind) {
  if (!scaleDirection) return 0;
  if (scaleDirection > 0 && (errorKind === 'capacity' || errorKind === 'invalid_tier')) {
    return 1; // Scale up: step to next higher tier on capacity or invalid tier
  }
  if (scaleDirection < 0 && errorKind === 'invalid_tier') {
    return -1; // Scale down: step to next lower tier on invalid region tier
  }
  if (scaleDirection < 0 && errorKind === 'capacity') {
    return 1; // Scale down: step back up 1 tier toward starting tier (save partial cost, never go lower)
  }
  return 0;
}

async function evaluateAndApplyCluster(opts) {
  const api = opts.api;
  const config = mergeDefaults(opts.config);
  const presets = opts.presets || {};
  const proj = opts.proj;
  const cluster = opts.cluster;
  const rawWin = opts.win;
  const win = {
    windowStart: rawWin.windowStart instanceof Date ? rawWin.windowStart : new Date(rawWin.windowStart),
    windowEnd: rawWin.windowEnd instanceof Date ? rawWin.windowEnd : new Date(rawWin.windowEnd),
    windowMinutes: rawWin.windowMinutes,
    bucketKey: rawWin.bucketKey
  };
  const runId = opts.runId;
  const now = opts.now instanceof Date ? opts.now : (opts.now ? new Date(opts.now) : win.windowStart);
  const lockSet = opts.lockSet || {};
  const shouldCollectDigest = Boolean(opts.shouldCollectDigest);
  const digestTarget = opts.digestTarget || null;

  const executions = [];
  const newLockKeys = [];
  const warnings = [];
  const digestEvents = [];
  let actionsApplied = 0;
  let dryRunCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  const parsed = parseClusterTags(cluster.tags, presets);
  for (let w = 0; w < parsed.warnings.length; w++) {
    warnings.push(proj.name + '/' + cluster.name + ': ' + parsed.warnings[w]);
  }
  if (!parsed.enabled || parsed.rules.length === 0) {
    return { executions, newLockKeys, warnings, digestEvents, actionsApplied, dryRunCount, skippedCount, errorCount };
  }

  if (shouldCollectDigest && isDedicatedCluster(cluster)) {
    const upcoming = generateUpcomingEvents(
      parsed.rules,
      win.windowStart,
      1,
      parsed.timezone || config.defaultTimezone || 'UTC'
    );
    for (let u = 0; u < upcoming.length; u++) {
      const ev = upcoming[u];
      const built = isSearchScaleAction(ev.rule.action)
        ? { summary: 'Scale Atlas Search deployment' }
        : buildClusterPatch(cluster, ev.rule.action, presets);
      digestEvents.push({
        scheduledUtcMs: ev.timestampUtc.getTime(),
        scheduledLocal: formatLocalTimestamp(ev.timestampUtc, digestTarget.timezone),
        projectName: proj.name,
        clusterName: cluster.name,
        ruleName: ev.rule.name,
        actionSummary: built.summary || ev.rule.action.type
      });
    }
  }

  return await evaluateAndApplyClusterRules({
    api, config, presets, proj, cluster, win, now, runId, lockSet, parsed,
    executions, newLockKeys, warnings, digestEvents, actionsApplied, dryRunCount, skippedCount, errorCount
  });
}

async function evaluateAndApplyClusterRules(ctx) {
  const { api, config, presets, proj, cluster, win, now, runId, lockSet, parsed, executions, newLockKeys, warnings, digestEvents } = ctx;
  let { actionsApplied, dryRunCount, skippedCount, errorCount } = ctx;

  for (let _once = 0; _once < 1; _once++) {

      const effectiveDryRun = parsed.dryRun !== null ? parsed.dryRun : Boolean(config.dryRun);
      const scanWin = getCatchUpWindow(win, config.catchUpWindowMinutes);

      // Auto-cleanup of expired ONCE tags (only after they age past the catch-up window)
      if (config.autoCleanupOneTimeTags && !effectiveDryRun && (!cluster.stateName || cluster.stateName === 'IDLE')) {
        const expiredKeys = findExpiredOnceTagKeys(parsed, scanWin.windowStart);
        if (expiredKeys.length > 0) {
          const remainingTags = (cluster.tags || []).filter(function (t) {
            return expiredKeys.indexOf(String(t.key || '').trim()) === -1;
          });
          try {
            await api.patchCluster(proj.id, cluster.name, { tags: remainingTags });
            cluster.tags = remainingTags;
          } catch (cleanErr) {
            warnings.push(proj.name + '/' + cluster.name + ': failed to clean expired ONCE tags: ' + cleanErr.message);
          }
        }
      }

      const matched = evaluateRulesForWindow(parsed.rules, scanWin, parsed.timezone);
      if (matched.length === 0) continue;

      const snoozeUntilDate = resolveSnoozeUntilDate(parsed);
      const activeBlackout = findActiveBlackout(now, config);
      const resolved = resolveConflicts(matched);

      for (let r = 0; r < resolved.length; r++) {
        const rule = resolved[r];
        const ruleBucketKey = rule.scheduledBucketKey || win.bucketKey;
        const isCatchUp = ruleBucketKey !== win.bucketKey;
        const lockKey = proj.id + ':' + cluster.name + ':' + rule.name + ':' + ruleBucketKey;
        if (lockSet[lockKey]) {
          if (!isCatchUp) skippedCount += 1;
          continue;
        }

        const execRecord = {
          runId: runId,
          timestamp: new Date(),
          bucketKey: win.bucketKey,
          scheduledBucketKey: ruleBucketKey,
          isCatchUp: isCatchUp,
          projectId: proj.id,
          projectName: proj.name,
          clusterName: cluster.name,
          ruleName: rule.name,
          source: rule.source,
          scheduleType: rule.schedule.type === 'ONCE' ? 'one-time' : 'recurring',
          status: 'skipped'
        };

        // Snooze & blackout checks
        if (snoozeUntilDate && now.getTime() < snoozeUntilDate.getTime()) {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Cluster snoozed until ' + snoozeUntilDate.toISOString();
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }
        if (activeBlackout) {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Active blackout window' + (activeBlackout.reason ? ': ' + activeBlackout.reason : '');
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }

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

        const policy = validateActionAgainstPolicy(rule.action, config, cluster, parsed.bounds);
        if (!policy.allowed) {
          execRecord.status = 'skipped';
          execRecord.errorMessage = 'Blocked by security policy: ' + policy.reason;
          skippedCount += 1;
          executions.push(execRecord);
          continue;
        }

        // Dedicated Atlas Search node scaling (separate Atlas endpoint)
        if (isSearchScaleAction(rule.action) && typeof api.getSearchDeployment === 'function' && typeof api.patchSearchDeployment === 'function') {
          let searchDeployment = null;
          try {
            searchDeployment = await api.getSearchDeployment(proj.id, cluster.name);
          } catch (sErr) {
            execRecord.status = 'error';
            execRecord.errorMessage = 'Failed to fetch search deployment: ' + sErr.message;
            errorCount += 1;
            executions.push(execRecord);
            continue;
          }
          const searchBuilt = buildSearchDeploymentPatch(searchDeployment, rule.action);
          execRecord.actionSummary = searchBuilt.summary;
          execRecord.patchPayload = redactSecrets(searchBuilt.patch);
          execRecord.diff = redactSecrets(searchBuilt.diff);
          if (searchBuilt.isNoOp) {
            execRecord.status = 'skipped';
            execRecord.errorMessage = 'No-op: search deployment already in desired state';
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
            let activeBuilt = searchBuilt;
            const searchDir = rule.action.searchTierDelta ? (rule.action.searchTierDelta > 0 ? 1 : -1) : 1;
            const fallbackAttempts = [];
            for (let attempt = 0; attempt < 10; attempt++) {
              try {
                await api.patchSearchDeployment(proj.id, cluster.name, activeBuilt.patch);
                execRecord.actionSummary = activeBuilt.summary;
                execRecord.patchPayload = redactSecrets(activeBuilt.patch);
                execRecord.diff = redactSecrets(activeBuilt.diff);
                if (fallbackAttempts.length > 0) execRecord.fallbackAttempts = fallbackAttempts;
                execRecord.status = 'applied';
                actionsApplied += 1;
                newLockKeys.push({ lockKey: lockKey, bucketKey: ruleBucketKey });
                lockSet[lockKey] = true;
                break;
              } catch (err) {
                const errKind = classifyTierPatchError(err.message);
                const stepDir = getFallbackStepDirection(searchDir, errKind);
                if (!stepDir) {
                  if (fallbackAttempts.length > 0) execRecord.fallbackAttempts = fallbackAttempts;
                  throw err;
                }
                fallbackAttempts.push({ summary: activeBuilt.summary, reason: errKind, error: err.message });
                const nextAction = stepActionForFallback(activeAction, stepDir);
                if (searchDir < 0 && activeAction.searchTierDelta && nextAction.searchTierDelta === 0) {
                  execRecord.fallbackAttempts = fallbackAttempts;
                  throw new Error(err.message + ' (no lower search tier with capacity available)');
                }
                const nextBuilt = buildSearchDeploymentPatch(searchDeployment, nextAction);
                if (nextBuilt.isNoOp || JSON.stringify(nextBuilt.patch) === JSON.stringify(activeBuilt.patch)) {
                  execRecord.fallbackAttempts = fallbackAttempts;
                  throw new Error(err.message + ' (no further search tier available on ladder)');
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
          const scaleDirection = getScaleDirection(rule.action, cluster);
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
              newLockKeys.push({ lockKey: lockKey, bucketKey: ruleBucketKey });
              lockSet[lockKey] = true;
              break;
            } catch (err) {
              const errKind = classifyTierPatchError(err.message);
              const stepDir = getFallbackStepDirection(scaleDirection, errKind);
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
              // On scale-down capacity fallback, stop if we've stepped all the way back to 0 (no-op)
              if (scaleDirection < 0 && ((activeAction.tierDelta && nextAction.tierDelta === 0) || (activeAction.analyticsTierDelta && nextAction.analyticsTierDelta === 0))) {
                execRecord.fallbackAttempts = fallbackAttempts;
                throw new Error(err.message + ' (no lower tier with capacity available)');
              }
              const nextPolicy = validateActionAgainstPolicy(nextAction, config, cluster, parsed.bounds);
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
  return { executions, newLockKeys, warnings, digestEvents, actionsApplied, dryRunCount, skippedCount, errorCount };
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

  const catchUpBuckets = getCatchUpBucketKeys(win, config.catchUpWindowMinutes);
  const secretTz = config.defaultTimezone || 'UTC';
  const secretLocal = utcToLocalParts(now, secretTz);
  const secretPad = function (n) { return n < 10 ? '0' + n : String(n); };
  const secretDateKey = secretLocal.year + '-' + secretPad(secretLocal.month) + '-' + secretPad(secretLocal.day);
  const secretLockKey = 'client_secret_expiry:' + secretDateKey;
  const existingLocks = stateStore
    ? await stateStore.getExistingLockKeys(catchUpBuckets, [secretLockKey])
    : [];
  const lockSet = {};
  for (let i = 0; i < existingLocks.length; i++) lockSet[existingLocks[i]] = true;

  const digestTarget =
    opts.webhookUrl && config.webhookMode !== 'off' ? getDailyDigestTarget(win, config) : null;
  const shouldCollectDigest = Boolean(digestTarget && !lockSet[digestTarget.lockKey]);
  const digestEvents = [];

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

      const clusterWorker = opts.clusterWorker || evaluateAndApplyCluster;
      let cRes = null;
      try {
        cRes = await clusterWorker({
          api: api,
          config: config,
          presets: presets,
          proj: proj,
          cluster: cluster,
          win: win,
          now: now,
          runId: runId,
          lockSet: lockSet,
          shouldCollectDigest: shouldCollectDigest,
          digestTarget: digestTarget
        });
      } catch (workerErr) {
        errorCount += 1;
        warnings.push(proj.name + '/' + cluster.name + ': cluster evaluation failed: ' + (workerErr && workerErr.message ? workerErr.message : String(workerErr)));
        continue;
      }
      if (cRes) {
        for (let i = 0; i < (cRes.executions || []).length; i++) executions.push(cRes.executions[i]);
        const clusterLockEntries = cRes.newLockKeys || [];
        for (let i = 0; i < clusterLockEntries.length; i++) {
          const entry = clusterLockEntries[i];
          const k = entry && typeof entry === 'object' ? entry.lockKey : entry;
          lockSet[k] = true;
        }
        // Persist locks immediately per cluster so a later failure/timeout never causes succeeded changes to retry
        if (stateStore && clusterLockEntries.length > 0) {
          await stateStore.recordLockKeys(clusterLockEntries, win.bucketKey);
        }
        for (let i = 0; i < (cRes.warnings || []).length; i++) warnings.push(cRes.warnings[i]);
        for (let i = 0; i < (cRes.digestEvents || []).length; i++) digestEvents.push(cRes.digestEvents[i]);
        actionsApplied += cRes.actionsApplied || 0;
        dryRunCount += cRes.dryRunCount || 0;
        skippedCount += cRes.skippedCount || 0;
        errorCount += cRes.errorCount || 0;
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

  if (shouldCollectDigest) {
    digestEvents.sort(function (a, b) { return a.scheduledUtcMs - b.scheduledUtcMs; });
    try {
      const notifyDigest = opts.notificationWorker
        ? function (p) { return opts.notificationWorker({ type: "daily_digest", payload: p }); }
        : sendDailyDigestNotification;
      const digestRes = await notifyDigest({
        webhookUrl: opts.webhookUrl,
        webhookChannel: config.webhookChannel,
        timezone: digestTarget.timezone,
        dateKey: digestTarget.dateKey,
        events: digestEvents,
        http: opts.http
      });
      if (digestRes && digestRes.sent) {
        newLockKeys.push(digestTarget.lockKey);
      }
    } catch (e) {
      warnings.push('Daily digest notification failed: ' + e.message);
    }
  }

  if (opts.webhookUrl && config.webhookMode !== 'off' && !lockSet[secretLockKey]) {
    const reminder = buildClientSecretExpiryReminder({
      expiresAt: config.clientSecretExpiresAt,
      expiresLocal: config.clientSecretExpiresAt
        ? formatLocalTimestamp(new Date(config.clientSecretExpiresAt), secretTz)
        : null,
      now: now,
      reminderDays: config.clientSecretReminderDays
    });
    if (reminder) {
      try {
        const notifySecret = opts.notificationWorker
          ? function (p) { return opts.notificationWorker({ type: 'client_secret_expiry', payload: p }); }
          : sendClientSecretExpiryReminder;
        const secretRes = await notifySecret({
          webhookUrl: opts.webhookUrl,
          webhookMode: config.webhookMode,
          webhookChannel: config.webhookChannel,
          expiresAt: config.clientSecretExpiresAt,
          expiresLocal: formatLocalTimestamp(new Date(config.clientSecretExpiresAt), secretTz),
          now: now,
          reminderDays: config.clientSecretReminderDays,
          http: opts.http
        });
        if (secretRes && secretRes.sent) {
          newLockKeys.push({ lockKey: secretLockKey, bucketKey: secretLockKey });
        }
      } catch (e) {
        warnings.push('Client secret expiry reminder failed: ' + e.message);
      }
    }
  }

  if (stateStore) {
    await stateStore.recordLockKeys(newLockKeys, win.bucketKey);
    await stateStore.insertExecutions(executions);
    await stateStore.insertRun(runSummary);
  }

  if (stateStore && typeof stateStore.pruneExpired === 'function') {
    try {
      const pruned = await stateStore.pruneExpired(now);
      if (pruned && pruned.error) warnings.push('State retention cleanup failed: ' + pruned.error);
    } catch (e) {
      warnings.push('State retention cleanup failed: ' + e.message);
    }
  }

  if (opts.webhookUrl) {
    try {
      const notifyRun = opts.notificationWorker
        ? function (p) { return opts.notificationWorker({ type: "run_summary", payload: p }); }
        : sendWebhookNotification;
      await notifyRun({
        webhookUrl: opts.webhookUrl,
        webhookMode: config.webhookMode,
        webhookChannel: config.webhookChannel,
        summary: runSummary,
        executions: executions,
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

      const snoozeUntilDate = resolveSnoozeUntilDate(parsed);
      const upcoming = generateUpcomingEvents(parsed.rules, now, days, parsed.timezone);
      for (let u = 0; u < upcoming.length; u++) {
        const ev = upcoming[u];
        const built = buildClusterPatch(cluster, ev.rule.action);
        const policy = validateActionAgainstPolicy(ev.rule.action, config, cluster, parsed.bounds);
        const evWarnings = [];

        if (!policy.allowed) evWarnings.push('Security policy would block: ' + policy.reason);
        if (snoozeUntilDate && ev.timestampUtc.getTime() < snoozeUntilDate.getTime()) {
          evWarnings.push('Cluster snoozed until ' + snoozeUntilDate.toISOString());
        }
        const bw = findActiveBlackout(ev.timestampUtc, config);
        if (bw) {
          evWarnings.push('Falls inside blackout window' + (bw.reason ? ': ' + bw.reason : ''));
        }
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
  evaluateAndApplyCluster: evaluateAndApplyCluster,
  previewUpcomingEvents: previewUpcomingEvents,
  getAuditHistory: getAuditHistory
};
