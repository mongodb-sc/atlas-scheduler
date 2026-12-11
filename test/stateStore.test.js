'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createStateStore } = require('../src/stateStore');

function fakeService({ failDeleteMany = false, failInsertMany = false } = {}) {
  const deletes = [];
  const inserts = [];
  const finds = [];
  const collections = {};
  function col(name) {
    if (!collections[name]) {
      collections[name] = {
        find: function (filter, projection) {
          finds.push({ collection: name, filter: filter, projection: projection });
          return { toArray: async function () { return [{ _id: 'k1', lockKey: 'k1' }]; } };
        },
        insertMany: async function (docs, options) {
          if (failInsertMany) throw new Error('E11000 duplicate key error');
          inserts.push({ collection: name, docs: docs, options: options || {} });
          return { insertedCount: docs.length };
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
    deletes: deletes,
    inserts: inserts,
    finds: finds,
    service: { db: function () { return { collection: col }; } }
  };
}

describe('stateStore.recordLockKeys', () => {
  it('stores each lockKey as _id so the built-in _id index enforces uniqueness', async () => {
    const f = fakeService();
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    await store.recordLockKeys(['p1:c1:r1:2026-12-11T12:00'], '2026-12-11T12:00');
    assert.equal(f.inserts.length, 1);
    assert.equal(f.inserts[0].collection, 'locks');
    const doc = f.inserts[0].docs[0];
    assert.equal(doc._id, 'p1:c1:r1:2026-12-11T12:00');
    assert.equal(doc.lockKey, 'p1:c1:r1:2026-12-11T12:00');
    assert.equal(doc.bucketKey, '2026-12-11T12:00');
  });

  it('tolerates duplicate-key errors from concurrent runs', async () => {
    const f = fakeService({ failInsertMany: true });
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    await assert.doesNotReject(store.recordLockKeys(['k'], 'b'));
  });

  it('supports per-entry bucketKey objects and multi-bucket $in lock lookups', async () => {
    const f = fakeService();
    const store = createStateStore(f.service, 'atlas_scheduler', 90);
    await store.recordLockKeys([
      { lockKey: 'p1:c1:r1:2026-12-11T12:00', bucketKey: '2026-12-11T12:00' }
    ], '2026-12-11T12:15');
    assert.equal(f.inserts[0].docs[0]._id, 'p1:c1:r1:2026-12-11T12:00');
    assert.equal(f.inserts[0].docs[0].bucketKey, '2026-12-11T12:00');

    const keys = await store.getExistingLockKeys(['2026-12-11T12:00', '2026-12-11T12:15']);
    assert.deepEqual(keys, ['k1']);
    assert.deepEqual(f.finds[0].filter, { bucketKey: { $in: ['2026-12-11T12:00', '2026-12-11T12:15'] } });

    await store.getExistingLockKeys(['2026-12-11T12:15'], ['client_secret_expiry:2026-12-11']);
    assert.deepEqual(f.finds[1].filter, {
      $or: [
        { bucketKey: { $in: ['2026-12-11T12:15'] } },
        { _id: { $in: ['client_secret_expiry:2026-12-11'] } }
      ]
    });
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
    const execDel = f.deletes.find((d) => d.collection === 'executions');
    assert.equal(execDel.filter.timestamp.$lt.getTime(), now.getTime() - 90 * 86400000);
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
    assert.deepEqual(await store.pruneExpired(new Date()), { runs: 0, executions: 0, locks: 0 });
    assert.deepEqual(await store.getExistingLockKeys('b'), []);
  });
});
