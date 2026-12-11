'use strict';

function createStateStore(mongodbService, dbName, retentionDays) {
  if (!mongodbService) {
    // Graceful no-op fallback if no cluster is linked
    return {
      enabled: false,
      pruneExpired: async function () { return { runs: 0, executions: 0, locks: 0 }; },
      getExistingLockKeys: async function () { return []; },
      recordLockKeys: async function () {},
      insertRun: async function () {},
      insertExecutions: async function () {},
      queryAuditHistory: async function () { return { runs: [], executions: [], note: 'No state cluster linked' }; }
    };
  }

  const db = mongodbService.db(dbName || 'atlas_scheduler');
  const runsCol = db.collection('runs');
  const executionsCol = db.collection('executions');
  const locksCol = db.collection('locks');
  const ttlSeconds = Math.max(1, retentionDays || 90) * 86400;

  return {
    enabled: true,
    // Retention is enforced by each run because App Services Functions cannot create indexes.
    // Returns counts, or { error } so runScheduler can surface the failure as a warning.
    pruneExpired: async function (now) {
      const at = now instanceof Date ? now : new Date(now || Date.now());
      const auditCut = new Date(at.getTime() - ttlSeconds * 1000);
      const lockCut = new Date(at.getTime() - 7 * 86400000);
      try {
        const r = await runsCol.deleteMany({ startedAt: { $lt: auditCut } });
        const e = await executionsCol.deleteMany({ timestamp: { $lt: auditCut } });
        const l = await locksCol.deleteMany({ createdAt: { $lt: lockCut } });
        return { runs: (r && r.deletedCount) || 0, executions: (e && e.deletedCount) || 0, locks: (l && l.deletedCount) || 0 };
      } catch (err) {
        return { error: err && err.message ? err.message : String(err) };
      }
    },
    getExistingLockKeys: async function (bucketKeys, extraLockKeys) {
      const clauses = [];
      if (Array.isArray(bucketKeys) && bucketKeys.length > 0) {
        clauses.push({ bucketKey: { $in: bucketKeys } });
      } else if (!Array.isArray(bucketKeys) && bucketKeys) {
        clauses.push({ bucketKey: bucketKeys });
      }
      if (Array.isArray(extraLockKeys) && extraLockKeys.length > 0) {
        clauses.push({ _id: { $in: extraLockKeys } });
      }
      if (clauses.length === 0) return [];
      const filter = clauses.length === 1 ? clauses[0] : { $or: clauses };
      const docs = await locksCol.find(filter, { lockKey: 1, _id: 1 }).toArray();
      return docs.map(function (d) { return d.lockKey || d._id; });
    },
    recordLockKeys: async function (entries, fallbackBucketKey) {
      if (!entries || entries.length === 0) return;
      const now = new Date();
      // _id = lockKey: MongoDB's built-in _id index makes concurrent runs fail on the same key.
      const docs = entries.map(function (entry) {
        const isObj = entry && typeof entry === 'object';
        const k = isObj ? entry.lockKey : entry;
        const bk = (isObj && entry.bucketKey) ? entry.bucketKey : fallbackBucketKey;
        return { _id: k, lockKey: k, bucketKey: bk, createdAt: now };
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
