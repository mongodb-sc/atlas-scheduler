'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createStateStore } = require('../src/stateStore');

function fakeService({ failCreateIndex = false, failDeleteMany = false } = {}) {
  const indexes = [];
  const deletes = [];
  const collections = {};
  function col(name) {
    if (!collections[name]) {
      collections[name] = {
        createIndex: async function (keys, options) {
          if (failCreateIndex) throw new Error('command createIndexes is not supported');
          indexes.push({ collection: name, keys: keys, options: options || {} });
          return 'ok';
        },
        deleteMany: async function (filter) {
          if (failDeleteMany) throw new Error('deleteMany failed');
          deletes.push({ collection: name, filter: filter });
          return { deletedCount: 2 };
        }
      };
    }
    return collections[name];
  }
  return {
    indexes: indexes,
    deletes: deletes,
    service: { db: function () { return { collection: col }; } }
  };
}

describe('stateStore.ensureIndexes', () => {
  it('creates the TTL and unique lockKey indexes and returns no errors', async () => {
    const f = fakeService();
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    const errors = await store.ensureIndexes();
    assert.deepEqual(errors, []);
    const ttlRuns = f.indexes.find((i) => i.collection === 'runs');
    assert.deepEqual(ttlRuns.keys, { startedAt: 1 });
    assert.equal(ttlRuns.options.expireAfterSeconds, 90 * 86400);
    const uniqueLock = f.indexes.find((i) => i.collection === 'locks' && i.keys.lockKey);
    assert.equal(uniqueLock.options.unique, true, 'lockKey must be a unique index');
    const lockTtl = f.indexes.find((i) => i.collection === 'locks' && i.keys.createdAt);
    assert.equal(lockTtl.options.expireAfterSeconds, 7 * 86400);
  });

  it('returns index failures instead of swallowing them', async () => {
    const f = fakeService({ failCreateIndex: true });
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    const errors = await store.ensureIndexes();
    assert.equal(errors.length, 5, 'every index failure is reported');
    assert.match(errors[0], /runs \{"startedAt":1\}: command createIndexes is not supported/);
    assert.ok(errors.some((e) => /locks \{"lockKey":1\}/.test(e)));
  });
});

describe('stateStore.pruneExpired', () => {
  it('deletes runs/executions older than retention and locks older than 7 days', async () => {
    const f = fakeService();
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    const now = new Date('2026-12-11T12:00:00Z');
    const res = await store.pruneExpired(now);
    assert.deepEqual(res, { runs: 2, executions: 2, locks: 2 });
    const runsDel = f.deletes.find((d) => d.collection === 'runs');
    assert.equal(runsDel.filter.startedAt.$lt.getTime(), now.getTime() - 90 * 86400000);
    const locksDel = f.deletes.find((d) => d.collection === 'locks');
    assert.equal(locksDel.filter.createdAt.$lt.getTime(), now.getTime() - 7 * 86400000);
  });

  it('reports a delete failure as an error object instead of throwing', async () => {
    const f = fakeService({ failDeleteMany: true });
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    const res = await store.pruneExpired(new Date());
    assert.equal(res.error, 'deleteMany failed');
  });
});

describe('stateStore without a linked cluster', () => {
  it('is a no-op that returns empty results', async () => {
    const store = createStateStore(null, 'atlas_scheduler', 90);
    assert.equal(store.enabled, false);
    assert.deepEqual(await store.ensureIndexes(), []);
    assert.deepEqual(await store.pruneExpired(new Date()), { runs: 0, executions: 0, locks: 0 });
  });
});
