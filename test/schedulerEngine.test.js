'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  runScheduler,
  evaluateAndApplyCluster,
  previewUpcomingEvents,
  getAuditHistory
} = require('../src/schedulerEngine');

function createMockStateStore() {
  const runs = [];
  const executions = [];
  const locks = {};
  return {
    runs: runs,
    executions: executions,
    locks: locks,
    ensureIndexes: async function () {},
    getExistingLockKeys: async function (bucketKey) {
      return Object.keys(locks).filter(function (k) { return locks[k] === bucketKey; });
    },
    recordLockKeys: async function (keys, bucketKey) {
      for (let i = 0; i < keys.length; i++) locks[keys[i]] = bucketKey;
    },
    insertRun: async function (doc) { runs.push(doc); },
    insertExecutions: async function (docs) {
      for (let i = 0; i < docs.length; i++) executions.push(docs[i]);
    },
    queryAuditHistory: async function () {
      return { runs: runs, executions: executions };
    }
  };
}

function createMockApi(projects, clustersByProject) {
  const patches = [];
  return {
    patches: patches,
    listProjects: async function () { return projects; },
    listClusters: async function (pid) { return clustersByProject[pid] || []; },
    patchCluster: async function (pid, clusterName, payload) {
      patches.push({ projectId: pid, clusterName: clusterName, payload: payload });
      return { name: clusterName };
    }
  };
}

describe('schedulerEngine', () => {
  it('executes due scale action, writes M0 audit & locks, and prevents duplicate run in same bucket', async () => {
    const api = createMockApi(
      [{ id: 'p1', name: 'Staging' }],
      {
        p1: [
          {
            name: 'api-staging',
            stateName: 'IDLE',
            paused: false,
            diskSizeGB: 40,
            tags: [
              { key: 'sched_tz', value: 'UTC' },
              { key: 'sched_up', value: 'MON-FRI 08.00@scale M30' }
            ],
            replicationSpecs: [
              {
                zoneName: 'Zone 1',
                regionConfigs: [
                  {
                    providerName: 'AWS',
                    regionName: 'US_EAST_1',
                    priority: 7,
                    electableSpecs: { instanceSize: 'M10', nodeCount: 3 }
                  }
                ]
              }
            ]
          }
        ]
      }
    );
    const stateStore = createMockStateStore();
    const config = { dryRun: false, windowMinutes: 15, maxInstanceSize: 'M80' };
    // 2026-12-10 is Thursday
    const now = new Date('2026-12-10T08:05:00Z');

    const res1 = await runScheduler({ api: api, stateStore: stateStore, config: config, presets: {}, now: now });
    assert.equal(res1.actionsApplied, 1);
    assert.equal(api.patches.length, 1);
    assert.equal(api.patches[0].payload.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize, 'M30');
    assert.equal(stateStore.runs.length, 1);
    assert.equal(stateStore.executions.length, 1);

    // Second run in the same 15-min bucket should be skipped via idempotency lock
    const res2 = await runScheduler({ api: api, stateStore: stateStore, config: config, presets: {}, now: now });
    assert.equal(res2.actionsApplied, 0);
    assert.equal(api.patches.length, 1);
  });

  it('surfaces state index failures as run warnings and still runs the scheduler', async () => {
    const api = createMockApi([{ id: 'p1', name: 'Staging' }], { p1: [] });
    const stateStore = createMockStateStore();
    stateStore.ensureIndexes = async function () {
      return ['locks {"lockKey":1}: command createIndexes is not supported'];
    };
    const config = { dryRun: true, windowMinutes: 15, maxInstanceSize: 'M80' };
    const res = await runScheduler({
      api: api,
      stateStore: stateStore,
      config: config,
      presets: {},
      now: new Date('2026-12-10T08:05:00Z')
    });
    assert.ok(
      res.warnings.some((w) => w.indexOf('State index setup failed: locks {"lockKey":1}') === 0),
      'index failure must be visible in the run warnings'
    );
    assert.equal(stateStore.runs.length, 1, 'the run is still recorded');
  });

  it('prunes expired audit state after each run and reports pruning failures as warnings', async () => {
    const api = createMockApi([{ id: 'p1', name: 'Staging' }], { p1: [] });
    const stateStore = createMockStateStore();
    let pruneCalls = 0;
    stateStore.pruneExpired = async function () {
      pruneCalls += 1;
      return { error: 'deleteMany failed' };
    };
    const config = { dryRun: true, windowMinutes: 15, maxInstanceSize: 'M80' };
    const res = await runScheduler({
      api: api,
      stateStore: stateStore,
      config: config,
      presets: {},
      now: new Date('2026-12-10T08:05:00Z')
    });
    assert.equal(pruneCalls, 1);
    assert.ok(res.warnings.includes('State retention cleanup failed: deleteMany failed'));
  });

  it('respects dryRun mode without calling patchCluster', async () => {
    const api = createMockApi(
      [{ id: 'p1', name: 'Dev' }],
      {
        p1: [
          {
            name: 'dev-1',
            stateName: 'IDLE',
            paused: false,
            tags: [{ key: 'sched_off', value: 'DAILY 20.00@pause' }],
            replicationSpecs: [
              { regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', electableSpecs: { instanceSize: 'M10' } }] }
            ]
          }
        ]
      }
    );
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api: api,
      stateStore: stateStore,
      config: { dryRun: true, windowMinutes: 15 },
      presets: {},
      now: new Date('2026-12-10T20:03:00Z')
    });
    assert.equal(res.dryRunCount, 1);
    assert.equal(res.actionsApplied, 0);
    assert.equal(api.patches.length, 0);
  });

  it('generates 7-day upcoming events preview with warnings', async () => {
    const api = createMockApi(
      [{ id: 'p1', name: 'Staging' }],
      {
        p1: [
          {
            name: 'api-staging',
            stateName: 'IDLE',
            paused: true,
            tags: [
              { key: 'sched_up', value: 'MON-FRI 08.00@scale M30' },
              { key: 'sched_bad', value: 'BROKEN_TAG' }
            ],
            replicationSpecs: [
              { regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', electableSpecs: { instanceSize: 'M10' } }] }
            ]
          }
        ]
      }
    );

    const report = await previewUpcomingEvents({
      api: api,
      config: { maxInstanceSize: 'M80' },
      presets: {},
      now: new Date('2026-12-10T00:00:00Z'),
      days: 7
    });

    assert.equal(report.summary.clustersScanned, 1);
    assert.equal(report.summary.clustersWithSchedules, 1);
    assert.equal(report.events.length, 5); // 5 weekdays in next 7 days
    assert.ok(report.warnings.length >= 1); // malformed sched_bad
    assert.ok(report.events[0].warnings.some(function (w) { return w.indexOf('paused') !== -1; }));
  });

  it('queries audit history from stateStore', async () => {
    const stateStore = createMockStateStore();
    await stateStore.insertRun({ runId: 'r1', actionsApplied: 2 });
    const history = await getAuditHistory({ stateStore: stateStore, days: 7 });
    assert.equal(history.runs.length, 1);
  });

  it('scale up (+1) automatically falls back to next higher tier on capacity or invalid tier errors', async () => {
    const attemptedSizes = [];
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_up', value: 'DAILY 08.00@scale +1' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M10', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async (pid, name, payload) => {
        const size = payload.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize;
        attemptedSizes.push(size);
        if (size === 'M20') throw new Error('Atlas Admin API error (400): INVALID_INSTANCE_SIZE not available in region');
        if (size === 'M30') throw new Error('Atlas Admin API error (503): OUT_OF_CAPACITY in AP_SOUTH_1');
        return {};
      }
    };
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api,
      stateStore,
      config: { dryRun: false, maxInstanceSize: 'M80' },
      now: new Date('2026-12-11T08:02:00Z')
    });
    assert.equal(res.actionsApplied, 1);
    assert.equal(res.errorCount, 0);
    assert.deepEqual(attemptedSizes, ['M20', 'M30', 'M40']);
    assert.equal(stateStore.executions[0].fallbackAttempts.length, 2);
  });

  it('scale up fallback stops at maxInstanceSize spend cap', async () => {
    const attemptedSizes = [];
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_up', value: 'DAILY 08.00@scale +1' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M60', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async (pid, name, payload) => {
        const size = payload.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize;
        attemptedSizes.push(size);
        throw new Error('Atlas Admin API error (503): OUT_OF_CAPACITY');
      }
    };
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api,
      stateStore,
      config: { dryRun: false, maxInstanceSize: 'M80' },
      now: new Date('2026-12-11T08:02:00Z')
    });
    assert.equal(res.actionsApplied, 0);
    assert.equal(res.errorCount, 1);
    assert.deepEqual(attemptedSizes, ['M80']);
    assert.match(stateStore.executions[0].errorMessage, /fallback stopped by policy/);
  });

  it('scale down (-2 from M80 -> M50) steps back up to M60 on capacity error, and skips invalid region tiers (M140 -> M100 -> M80)', async () => {
    // Case A: capacity error on scale down -2 (M80 -> M50) -> tries M60 (partial cost savings, never lower than M50)
    const capAttempts = [];
    const capApi = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_down', value: 'DAILY 20.00@scale -2' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M80', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async (pid, name, payload) => {
        const size = payload.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize;
        capAttempts.push(size);
        if (size === 'M50') throw new Error('Atlas Admin API error (503): OUT_OF_CAPACITY');
        return {};
      }
    };
    const capRes = await runScheduler({
      api: capApi,
      stateStore: createMockStateStore(),
      config: { dryRun: false, maxInstanceSize: 'M200' },
      now: new Date('2026-12-11T20:02:00Z')
    });
    assert.equal(capRes.actionsApplied, 1);
    assert.equal(capRes.errorCount, 0);
    assert.deepEqual(capAttempts, ['M50', 'M60']);

    // Case B: invalid tier (M100 not available in region) on scale down from M140 -> falls back to M80
    const invAttempts = [];
    const invApi = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_down', value: 'DAILY 20.00@scale -1' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M140', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async (pid, name, payload) => {
        const size = payload.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize;
        invAttempts.push(size);
        if (size === 'M100') throw new Error('Atlas Admin API error (400): INVALID_INSTANCE_SIZE M100 not available in region');
        return {};
      }
    };
    const invRes = await runScheduler({
      api: invApi,
      stateStore: createMockStateStore(),
      config: { dryRun: false, maxInstanceSize: 'M200' },
      now: new Date('2026-12-11T20:02:00Z')
    });
    assert.equal(invRes.actionsApplied, 1);
    assert.equal(invRes.errorCount, 0);
    assert.deepEqual(invAttempts, ['M100', 'M80']);
  });

  it('explicit scale up (scale M60 from M40) falls back to next higher tier (M80) when M60 is unavailable', async () => {
    const attemptedSizes = [];
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_up', value: 'DAILY 08.00@scale M60' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M40', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async (pid, name, payload) => {
        const size = payload.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize;
        attemptedSizes.push(size);
        if (size === 'M60') throw new Error('Atlas Admin API error (503): OUT_OF_CAPACITY in AP_SOUTH_1');
        return {};
      }
    };
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api,
      stateStore,
      config: { dryRun: false, maxInstanceSize: 'M80' },
      now: new Date('2026-12-11T08:02:00Z')
    });
    assert.equal(res.actionsApplied, 1);
    assert.equal(res.errorCount, 0);
    assert.deepEqual(attemptedSizes, ['M60', 'M80']);
  });

  it('skips execution when cluster is snoozed or inside a blackout window', async () => {
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'snoozed-c',
          stateName: 'IDLE',
          paused: false,
          tags: [
            { key: 'sched_snooze_until', value: '2026-12-12 00.00' },
            { key: 'sched_down', value: 'DAILY 20.00@scale -1' }
          ],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', priority: 7, electableSpecs: { instanceSize: 'M40', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async () => { throw new Error('should not patch while snoozed'); }
    };
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api,
      stateStore,
      config: { dryRun: false },
      now: new Date('2026-12-11T20:02:00Z')
    });
    assert.equal(res.actionsApplied, 0);
    assert.equal(res.skippedCount, 1);
    assert.match(stateStore.executions[0].errorMessage, /snoozed until/i);

    const bwState = createMockStateStore();
    const bwApi = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'bw-c',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_down', value: 'DAILY 20.00@scale -1' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', priority: 7, electableSpecs: { instanceSize: 'M40', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async () => { throw new Error('should not patch during blackout'); }
    };
    const bwRes = await runScheduler({
      api: bwApi,
      stateStore: bwState,
      config: {
        dryRun: false,
        blackoutWindows: [{ start: '2026-12-11T00:00:00Z', end: '2026-12-12T00:00:00Z', reason: 'Year-end freeze' }]
      },
      now: new Date('2026-12-11T20:02:00Z')
    });
    assert.equal(bwRes.actionsApplied, 0);
    assert.equal(bwRes.skippedCount, 1);
    assert.match(bwState.executions[0].errorMessage, /Year-end freeze/);
  });

  it('auto-cleans expired ONCE tags when autoCleanupOneTimeTags is true', async () => {
    const patches = [];
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [
            { key: 'env', value: 'dev' },
            { key: 'sched_old_launch', value: 'ONCE 2026-12-10 08.00@scale M40' },
            { key: 'sched_keep', value: 'DAILY 20.00@pause' }
          ],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', priority: 7, electableSpecs: { instanceSize: 'M10', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async (pid, name, payload) => { patches.push(payload); return {}; }
    };
    await runScheduler({
      api,
      stateStore: createMockStateStore(),
      config: { dryRun: false, autoCleanupOneTimeTags: true },
      now: new Date('2026-12-11T10:05:00Z')
    });
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].tags.map((t) => t.key), ['env', 'sched_keep']);
  });

  it('scales dedicated Atlas Search nodes and falls back on capacity error', async () => {
    const attemptedSearchTiers = [];
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_search_up', value: 'DAILY 08.00@scale search +1' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', priority: 7, electableSpecs: { instanceSize: 'M30', nodeCount: 3 } }] }
          ]
        }
      ],
      getSearchDeployment: async () => ({ specs: [{ instanceSize: 'S20_HIGHCPU_NVME', nodeCount: 2 }] }),
      patchSearchDeployment: async (pid, name, payload) => {
        const tier = payload.specs[0].instanceSize;
        attemptedSearchTiers.push(tier);
        if (tier === 'S30_HIGHCPU_NVME') throw new Error('Atlas Admin API error (503): OUT_OF_CAPACITY');
        return {};
      },
      patchCluster: async () => { throw new Error('should call patchSearchDeployment, not patchCluster'); }
    };
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api,
      stateStore,
      config: { dryRun: false },
      now: new Date('2026-12-11T08:02:00Z')
    });
    assert.equal(res.actionsApplied, 1);
    assert.equal(res.errorCount, 0);
    assert.deepEqual(attemptedSearchTiers, ['S30_HIGHCPU_NVME', 'S40_HIGHCPU_NVME']);
  });

  it('sends a daily 9 AM 24-hour digest in defaultTimezone once per day via idempotency lock', async () => {
    const posted = [];
    const http = { post: async (req) => { posted.push(JSON.parse(req.body)); return { statusCode: 200 }; } };
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [
            { key: 'sched_tz', value: 'Asia_Kolkata' },
            { key: 'sched_night_off', value: 'DAILY 20.00@pause' }
          ],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M20', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async () => ({})
    };
    const stateStore = createMockStateStore();
    // 09:00 Asia_Kolkata (UTC+5:30) = 03:30 UTC
    const nineAmIst = new Date('2026-12-11T03:32:00Z');
    await runScheduler({
      api,
      stateStore,
      http,
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/AAA/messages',
      config: { dryRun: false, defaultTimezone: 'Asia_Kolkata', dailyDigestEnabled: true, dailyDigestHour: 9 },
      now: nineAmIst
    });
    assert.equal(posted.length, 1);
    assert.match(posted[0].text, /Daily Digest \(2026-12-11, next 24h\)/);
    assert.match(posted[0].text, /c1 \(night_off\): Pause cluster/);

    // Re-running in the same 09:00 bucket does not send a duplicate digest
    await runScheduler({
      api,
      stateStore,
      http,
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/AAA/messages',
      config: { dryRun: false, defaultTimezone: 'Asia_Kolkata', dailyDigestEnabled: true, dailyDigestHour: 9 },
      now: nineAmIst
    });
    assert.equal(posted.length, 1);
  });

  it('delegates per-cluster execution and notifications to modular workers when injected', async () => {
    const workerCalls = [];
    const notifyCalls = [];
    const api = {
      listProjects: async () => [{ id: 'p1', name: 'Prod' }],
      listClusters: async () => [
        {
          name: 'c1',
          stateName: 'IDLE',
          paused: false,
          tags: [{ key: 'sched_up', value: 'DAILY 08.00@scale M20' }],
          replicationSpecs: [
            { regionConfigs: [{ providerName: 'AWS', regionName: 'AP_SOUTH_1', priority: 7, electableSpecs: { instanceSize: 'M10', nodeCount: 3 } }] }
          ]
        }
      ],
      patchCluster: async () => ({})
    };
    const stateStore = createMockStateStore();
    const res = await runScheduler({
      api,
      stateStore,
      webhookUrl: 'configured',
      config: { dryRun: false, maxInstanceSize: 'M80', webhookMode: 'all' },
      now: new Date('2026-12-11T08:02:00Z'),
      clusterWorker: async (args) => {
        workerCalls.push(args.cluster.name);
        return await evaluateAndApplyCluster({
          ...args,
          win: {
            windowStart: args.win.windowStart.toISOString(),
            windowEnd: args.win.windowEnd.toISOString(),
            windowMinutes: args.win.windowMinutes,
            bucketKey: args.win.bucketKey
          }
        });
      },
      notificationWorker: async (args) => {
        notifyCalls.push(args.type);
        return { sent: true };
      }
    });
    assert.deepEqual(workerCalls, ['c1']);
    assert.deepEqual(notifyCalls, ['run_summary']);
    assert.equal(res.actionsApplied, 1);
    assert.equal(res.errorCount, 0);
  });
});
