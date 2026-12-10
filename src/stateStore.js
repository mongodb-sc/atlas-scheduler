'use strict';

function createStateStore(mongodbService, dbName, retentionDays) {
  if (!mongodbService) {
    // Graceful no-op fallback if no cluster is linked
    return {
      enabled: false,
      ensureIndexes: async function () {},
      getExistingLockKeys: async function () { return []; },
      recordLockKeys: async function () {},
      insertRun: async function () {},
      insertExecutions: async function () {},
      queryAuditHistory: async function () { return { runs: [], executions: [], note: 'No state cluster linked' }; }
    };
  }

  const db = mongodbService.db(dbName || 'atlas_tag_scheduler');
  const runsCol = db.collection('runs');
  const executionsCol = db.collection('executions');
  const locksCol = db.collection('locks');
  const ttlSeconds = Math.max(1, retentionDays || 90) * 86400;

  return {
    enabled: true,
    ensureIndexes: async function () {
      // Idempotent TTL & query index creation (safe on M0)
      try {
        await runsCol.createIndex({ startedAt: 1 }, { expireAfterSeconds: ttlSeconds });
        await executionsCol.createIndex({ timestamp: 1 }, { expireAfterSeconds: ttlSeconds });
        await executionsCol.createIndex({ projectId: 1, clusterName: 1, timestamp: -1 });
        await locksCol.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 86400 });
        await locksCol.createIndex({ lockKey: 1 }, { unique: true });
      } catch (e) {
        // Ignore index-already-exists / option mismatch errors
      }
    },
    getExistingLockKeys: async function (bucketKey) {
      const docs = await locksCol.find({ bucketKey: bucketKey }, { lockKey: 1 }).toArray();
      return docs.map(function (d) { return d.lockKey; });
    },
    recordLockKeys: async function (keys, bucketKey) {
      if (!keys || keys.length === 0) return;
      const now = new Date();
      const docs = keys.map(function (k) {
        return { lockKey: k, bucketKey: bucketKey, createdAt: now };
      });
      try {
        await locksCol.insertMany(docs, { ordered: false });
      } catch (e) {
        // Ignore duplicate key errors on concurrent retries
      }
    },
    insertRun: async function (doc) {
      await runsCol.insertOne(doc);
    },
    insertExecutions: async function (docs) {
      if (!docs || docs.length === 0) return;
      await executionsCol.insertMany(docs);
    },
    queryAuditHistory: async function (opts) {
      const days = Math.min(Math.max((opts && opts.days) || 7, 1), 90);
      const since = new Date(Date.now() - days * 86400000);
      const execFilter = { timestamp: { $gte: since } };
      if (opts && opts.projectId) execFilter.projectId = opts.projectId;
      if (opts && opts.clusterName) execFilter.clusterName = opts.clusterName;
      if (opts && opts.status) execFilter.status = opts.status;

      const runs = await runsCol.find({ startedAt: { $gte: since } }).sort({ startedAt: -1 }).limit(50).toArray();
      const executions = await executionsCol.find(execFilter).sort({ timestamp: -1 }).limit(200).toArray();
      return { runs: runs, executions: executions };
    }
  };
}

module.exports = {
  createStateStore
};
