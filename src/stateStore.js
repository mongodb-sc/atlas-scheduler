'use strict';

function createStateStore(mongodbService, dbName, retentionDays) {
  if (!mongodbService) {
    // Graceful no-op fallback if no cluster is linked
    return {
      enabled: false,
      ensureIndexes: async function () { return []; },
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
    // Idempotent TTL & unique index creation. Failures are RETURNED (never swallowed) so
    // runScheduler can surface them as run warnings. The unique lockKey index is what makes
    // the idempotency lock hold under concurrent runs.
    ensureIndexes: async function () {
      const specs = [
        { col: runsCol, name: 'runs', keys: { startedAt: 1 }, options: { expireAfterSeconds: ttlSeconds } },
        { col: executionsCol, name: 'executions', keys: { timestamp: 1 }, options: { expireAfterSeconds: ttlSeconds } },
        { col: executionsCol, name: 'executions', keys: { projectId: 1, clusterName: 1, timestamp: -1 }, options: {} },
        { col: locksCol, name: 'locks', keys: { createdAt: 1 }, options: { expireAfterSeconds: 7 * 86400 } },
        { col: locksCol, name: 'locks', keys: { lockKey: 1 }, options: { unique: true } }
      ];
      const errors = [];
      for (let i = 0; i < specs.length; i++) {
        const spec = specs[i];
        try {
          await spec.col.createIndex(spec.keys, spec.options);
        } catch (e) {
          errors.push(spec.name + ' ' + JSON.stringify(spec.keys) + ': ' + (e && e.message ? e.message : String(e)));
        }
      }
      return errors;
    },
    // Retention fallback in code: removes records older than the retention window, so audit
    // data stays bounded even if the TTL indexes are missing. Returns counts or { error }.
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
