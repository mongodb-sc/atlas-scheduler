'use strict';

/**
 * Install/upgrade orchestration primitives for App Services.
 *
 * Everything here is dependency-injected (no direct fetch) so the logic that
 * decides *what* to create/update/verify can be unit-tested with node:test.
 * The scripts in scripts/ supply the real HTTP functions.
 */

const TRIGGER_NAME = 'atlasTagSchedulerTrigger';
const TRIGGER_SCHEDULE = '*/15 * * * *';
const RUNTIME_SA_NAME = 'atlas-scheduler-runtime';
const RUNTIME_SA_SECRET_HOURS = 8760;
const RUNTIME_FUNCTIONS = [
  'runScheduler',
  'evaluateAndApplyCluster',
  'sendNotifications',
  'previewUpcomingEvents',
  'getAuditHistory'
];

/**
 * Reads the bundle version stamped into a built function by scripts/build-functions.mjs.
 * Returns null for unknown/legacy sources, so callers can say "unknown" instead of guessing.
 */
function parseBundleVersion(source) {
  const m = /SCHEDULER_BUNDLE_VERSION\s*=\s*"([^"]+)"/.exec(String(source || ''));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Request body builders (shapes verified against App Services Admin API v3)
// ---------------------------------------------------------------------------

function buildFunctionBody(name, source) {
  // Private: not callable from client SDKs. Triggers and the Function console still can call it.
  return { name: name, source: source, private: true, run_as_system: true };
}

function buildPlainValueBody(name, value) {
  return { name: name, value: value, from_secret: false, private: true };
}

function buildSecretValueBody(secretName) {
  // For from_secret values, `value` is the NAME of the Secret the value exposes.
  return { name: secretName, value: secretName, from_secret: true, private: true };
}

function buildScheduledTriggerBody({ functionId, schedule = TRIGGER_SCHEDULE, name = TRIGGER_NAME }) {
  if (!functionId) throw new Error('buildScheduledTriggerBody: functionId is required');
  return {
    name: name,
    type: 'SCHEDULED',
    disabled: false,
    function_id: functionId,
    config: { schedule: schedule }
  };
}

// ---------------------------------------------------------------------------
// Idempotent find-or-create / update
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<{action: 'created'|'updated'|'kept', id: string|null}>}
 */
async function upsertByName({ list, create, update, name, body, updateIfExists = true }) {
  const items = (await list()) || [];
  const existing = items.find((item) => item.name === name);

  if (!existing) {
    const created = await create(body);
    return { action: 'created', id: created && created._id ? created._id : null };
  }
  if (!updateIfExists) {
    return { action: 'kept', id: existing._id || null };
  }
  await update(existing._id, body);
  return { action: 'updated', id: existing._id || null };
}

// ---------------------------------------------------------------------------
// Deployment draft lifecycle (all App Services changes land atomically)
// ---------------------------------------------------------------------------

/**
 * Creates a deployment draft, runs `apply(draft)`, deploys the draft on success,
 * and discards the draft on any failure so no half-applied state is left behind.
 */
async function runInDeploymentDraft({ createDraft, discardDraft, deploy, apply, deployName }) {
  let draft;
  try {
    draft = await createDraft();
  } catch (err) {
    throw new Error(
      `Could not create an App Services deployment draft (${err.message}). ` +
        'If the App Services UI has an unpublished draft open for this app, ' +
        'discard it under Deployment in the Atlas UI and re-run the command.'
    );
  }
  if (!draft || !draft._id) {
    throw new Error('App Services did not return a draft _id; aborting before any changes.');
  }

  let result;
  try {
    result = await apply(draft);
    await deploy(draft, deployName);
  } catch (err) {
    try {
      await discardDraft(draft);
    } catch (cleanupErr) {
      err.message += ` (also failed to discard draft ${draft._id}: ${cleanupErr.message})`;
    }
    throw err;
  }
  return { draftId: draft._id, result: result };
}

/**
 * Freshly created apps can already have a draft (App Services returns 409 DraftAlreadyExists
 * on the first POST /drafts). For an app created in this run there is no user work to lose,
 * so that draft is discarded. For a pre-existing app, a draft may hold unpublished changes,
 * so this refuses and tells the operator what to do.
 *
 * @returns {Promise<{discarded: boolean, draftId: string|null}>}
 */
async function clearDraftForFreshApp({ getDraft, discardDraft, appWasCreatedThisRun }) {
  const existing = await getDraft();
  if (!existing || !existing._id) return { discarded: false, draftId: null };

  if (!appWasCreatedThisRun) {
    throw new Error(
      `The existing app already has an open deployment draft (${existing._id}). It may contain ` +
        'unpublished changes, so the installer will not discard it. Review it under Deployment in ' +
        'the Atlas UI, then discard or deploy it and re-run.'
    );
  }
  await discardDraft(existing);
  return { discarded: true, draftId: existing._id };
}

// ---------------------------------------------------------------------------
// Polling helper (e.g. wait for an M0 cluster to reach IDLE)
// ---------------------------------------------------------------------------

async function pollUntil({
  check,
  label,
  timeoutMs = 20 * 60 * 1000,
  intervalMs = 30 * 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now()
}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (now() >= deadline) {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${label}`);
    }
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Post-install verification
// ---------------------------------------------------------------------------

/**
 * Compares what App Services reports back against what the installer intended.
 * @param {{functions: Array, triggers: Array, values: Array, secrets: Array}} observed
 * @param {{functions: string[], trigger: string, values: Array<{name: string, fromSecret: boolean}>, secrets: string[]}} expected
 * @returns {string[]} human-readable gaps; empty array means everything is in place
 */
function findInstallGaps(observed, expected) {
  const gaps = [];
  const fnNames = new Set((observed.functions || []).map((f) => f.name));
  for (const name of expected.functions) {
    if (!fnNames.has(name)) gaps.push(`function "${name}" is missing`);
  }

  const trigger = (observed.triggers || []).find((t) => t.name === expected.trigger);
  if (!trigger) {
    gaps.push(`trigger "${expected.trigger}" is missing`);
  } else if (trigger.disabled === true) {
    gaps.push(`trigger "${expected.trigger}" is disabled`);
  }

  const valueByName = new Map((observed.values || []).map((v) => [v.name, v]));
  for (const v of expected.values) {
    const got = valueByName.get(v.name);
    if (!got) {
      gaps.push(`value "${v.name}" is missing`);
    } else if (Boolean(got.from_secret) !== v.fromSecret) {
      gaps.push(`value "${v.name}" has from_secret=${Boolean(got.from_secret)} (expected ${v.fromSecret})`);
    }
  }

  const secretNames = new Set((observed.secrets || []).map((s) => s.name));
  for (const name of expected.secrets) {
    if (!secretNames.has(name)) gaps.push(`secret "${name}" is missing`);
  }
  return gaps;
}

// ---------------------------------------------------------------------------
// Runtime Service Account: find-or-create by fixed name; mint a fresh secret on re-run
// ---------------------------------------------------------------------------

/**
 * @param {object} api
 * @param {(path: string) => Promise<any>} api.get
 * @param {(path: string, body: object) => Promise<any>} api.post
 * @param {string} orgId
 * @returns {Promise<{clientId: string, secret: string, created: boolean}>}
 */
async function ensureRuntimeServiceAccount(api, orgId) {
  const listed = await api.get(`/orgs/${orgId}/serviceAccounts?itemsPerPage=500`);
  const existing = ((listed && listed.results) || []).find((sa) => sa.name === RUNTIME_SA_NAME);

  if (!existing) {
    // Mint the secret on the secrets endpoint, not on account creation. Account creation
    // has returned a ~7-day secret while this endpoint honors the requested 8760 hours.
    const sa = await api.post(`/orgs/${orgId}/serviceAccounts`, {
      name: RUNTIME_SA_NAME,
      description: 'Least-privilege runtime Service Account for Atlas Scheduler, created by the installer',
      roles: ['ORG_READ_ONLY'],
      withoutInitialSecret: true
    });
    if (!sa || !sa.clientId) {
      throw new Error('Service Account was created but no client ID was returned; refusing to continue.');
    }
    const minted = await api.post(`/orgs/${orgId}/serviceAccounts/${sa.clientId}/secrets`, {
      secretExpiresAfterHours: RUNTIME_SA_SECRET_HOURS
    });
    const secret = minted && minted.secret ? minted.secret : null;
    if (!secret) {
      throw new Error(`Could not mint a secret for new Service Account ${sa.clientId}.`);
    }
    return { clientId: sa.clientId, secret: secret, expiresAt: minted.expiresAt || null, created: true };
  }

  // Atlas allows at most 2 secrets per Service Account. If 2 already exist, revoke the oldest
  // before minting a fresh one so re-running the installer is always idempotent.
  const existingSecrets = Array.isArray(existing.secrets) ? existing.secrets.slice() : [];
  if (existingSecrets.length >= 2 && typeof api.del === 'function') {
    existingSecrets.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const oldest = existingSecrets[0];
    if (oldest && oldest.id) {
      await api.del(`/orgs/${orgId}/serviceAccounts/${existing.clientId}/secrets/${oldest.id}`);
    }
  }

  // Existing secrets cannot be read back, so mint a fresh one for this install.
  const minted = await api.post(`/orgs/${orgId}/serviceAccounts/${existing.clientId}/secrets`, {
    secretExpiresAfterHours: RUNTIME_SA_SECRET_HOURS
  });
  const secret = minted && minted.secret ? minted.secret : null;
  if (!secret) {
    throw new Error(`Could not mint a new secret for existing Service Account ${existing.clientId}.`);
  }
  return { clientId: existing.clientId, secret: secret, expiresAt: minted.expiresAt || null, created: false };
}

/**
 * Hours from `now` until `expiresAt`. Null when the timestamp is missing or invalid.
 */
function issuedLifetimeHours(expiresAt, now) {
  const exp = new Date(expiresAt);
  const t = now ? new Date(now) : new Date();
  if (!expiresAt || isNaN(exp.getTime()) || isNaN(t.getTime())) return null;
  return (exp.getTime() - t.getTime()) / 3600000;
}

/**
 * Expiry of the runtime secret the scheduler is actually using.
 * Atlas will not return the secret value again, so the most recently used secret is the one
 * stored in ATLAS_CLIENT_SECRET. Returns null when none has been used.
 */
function readActiveRuntimeSecretExpiry(serviceAccounts) {
  const list = Array.isArray(serviceAccounts)
    ? serviceAccounts
    : (serviceAccounts && serviceAccounts.results) || [];
  const sa = list.find(function (item) { return item && item.name === RUNTIME_SA_NAME; });
  if (!sa || !Array.isArray(sa.secrets)) return null;
  const used = sa.secrets.filter(function (s) { return s && s.expiresAt && s.lastUsedAt; });
  used.sort(function (a, b) { return String(b.lastUsedAt).localeCompare(String(a.lastUsedAt)); });
  return used.length > 0 ? used[0].expiresAt : null;
}

// ---------------------------------------------------------------------------
// Grant runtime Service Account Project Cluster Manager across org projects
// ---------------------------------------------------------------------------

/**
 * Filters org projects for automatic Project Cluster Manager grant.
 * Always excludes the scheduler's own state project, plus any comma-separated
 * project names or IDs provided by the operator.
 */
function selectProjectsForGrant(allProjects, { stateProjectId, excludeInput } = {}) {
  const rawList = Array.isArray(excludeInput)
    ? excludeInput
    : String(excludeInput || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const excludeSet = new Set(rawList.map((s) => s.toLowerCase()));

  const toGrant = [];
  const excluded = [];
  for (const p of allProjects || []) {
    const idLower = String(p.id || '').toLowerCase();
    const nameLower = String(p.name || '').toLowerCase();
    if (p.id === stateProjectId || excludeSet.has(idLower) || excludeSet.has(nameLower)) {
      excluded.push(p);
    } else {
      toGrant.push(p);
    }
  }
  return { toGrant, excluded };
}

/**
 * Invites the runtime Service Account to each target project with GROUP_CLUSTER_MANAGER.
 * Treats HTTP 409 (already assigned) as idempotent success.
 */
async function grantServiceAccountToProjects(api, { clientId, projects }) {
  const results = [];
  for (const p of projects || []) {
    try {
      await api.post(`/groups/${p.id}/serviceAccounts/${clientId}:invite`, {
        roles: ['GROUP_CLUSTER_MANAGER']
      });
      results.push({ id: p.id, name: p.name, status: 'granted' });
    } catch (err) {
      if (/\(409\)/.test(err.message) || /already/i.test(err.message)) {
        results.push({ id: p.id, name: p.name, status: 'already_assigned' });
      } else {
        results.push({ id: p.id, name: p.name, status: 'failed', error: err.message });
      }
    }
  }
  return results;
}

module.exports = {
  TRIGGER_NAME,
  TRIGGER_SCHEDULE,
  RUNTIME_SA_NAME,
  RUNTIME_SA_SECRET_HOURS,
  RUNTIME_FUNCTIONS,
  issuedLifetimeHours,
  readActiveRuntimeSecretExpiry,
  parseBundleVersion,
  buildFunctionBody,
  buildPlainValueBody,
  buildSecretValueBody,
  buildScheduledTriggerBody,
  upsertByName,
  runInDeploymentDraft,
  clearDraftForFreshApp,
  pollUntil,
  findInstallGaps,
  ensureRuntimeServiceAccount,
  selectProjectsForGrant,
  grantServiceAccountToProjects
};
