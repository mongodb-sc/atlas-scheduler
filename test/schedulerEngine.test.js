'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  runScheduler,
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
});
