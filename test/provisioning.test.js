'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  TRIGGER_NAME,
  RUNTIME_SA_NAME,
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
  RUNTIME_SA_SECRET_HOURS,
  issuedLifetimeHours,
  readActiveRuntimeSecretExpiry,
  selectProjectsForGrant,
  grantServiceAccountToProjects
} = require('../src/provisioning');

describe('parseBundleVersion', () => {
  it('reads the version stamped into a built function bundle', () => {
    const src = '// built\nvar SCHEDULER_BUNDLE_VERSION = "1.2.3";\nexports = async function () {};';
    assert.equal(parseBundleVersion(src), '1.2.3');
  });

  it('returns null for legacy or empty sources instead of guessing', () => {
    assert.equal(parseBundleVersion('exports = async function () {};'), null);
    assert.equal(parseBundleVersion(undefined), null);
  });
});

describe('request body builders', () => {
  it('builds private, run_as_system function bodies', () => {
    assert.deepEqual(buildFunctionBody('runScheduler', 'exports = 1;'), {
      name: 'runScheduler',
      source: 'exports = 1;',
      private: true,
      run_as_system: true
    });
  });

  it('builds plain and secret-backed value bodies', () => {
    assert.deepEqual(buildPlainValueBody('SCHEDULER_VERSION', '1.0.0'), {
      name: 'SCHEDULER_VERSION',
      value: '1.0.0',
      from_secret: false,
      private: true
    });
    assert.deepEqual(buildSecretValueBody('ATLAS_CLIENT_SECRET'), {
      name: 'ATLAS_CLIENT_SECRET',
      value: 'ATLAS_CLIENT_SECRET',
      from_secret: true,
      private: true
    });
  });

  it('builds a SCHEDULED trigger with a top-level function_id (not event_processors)', () => {
    const body = buildScheduledTriggerBody({ functionId: 'abc123' });
    assert.equal(body.name, TRIGGER_NAME);
    assert.equal(body.type, 'SCHEDULED');
    assert.equal(body.disabled, false);
    assert.equal(body.function_id, 'abc123');
    assert.equal(body.config.schedule, '*/15 * * * *');
    assert.equal(body.event_processors, undefined);
  });

  it('refuses to build a trigger without a function id', () => {
    assert.throws(() => buildScheduledTriggerBody({}), /functionId is required/);
  });
});

describe('upsertByName', () => {
  it('creates when missing and returns the new id', async () => {
    const calls = [];
    const res = await upsertByName({
      list: async () => [],
      create: async (body) => {
        calls.push(['create', body]);
        return { _id: 'new1' };
      },
      update: async () => calls.push(['update']),
      name: 'x',
      body: { name: 'x' }
    });
    assert.deepEqual(res, { action: 'created', id: 'new1' });
    assert.deepEqual(calls, [['create', { name: 'x' }]]);
  });

  it('updates in place when the item already exists (idempotent re-run)', async () => {
    const calls = [];
    const res = await upsertByName({
      list: async () => [{ _id: 'e1', name: 'x' }],
      create: async () => calls.push(['create']),
      update: async (id, body) => calls.push(['update', id, body]),
      name: 'x',
      body: { name: 'x', v: 2 }
    });
    assert.deepEqual(res, { action: 'updated', id: 'e1' });
    assert.deepEqual(calls, [['update', 'e1', { name: 'x', v: 2 }]]);
  });

  it('keeps customer-edited items untouched when updateIfExists is false', async () => {
    const calls = [];
    const res = await upsertByName({
      list: async () => [{ _id: 'cfg', name: 'SCHEDULER_CONFIG' }],
      create: async () => calls.push(['create']),
      update: async () => calls.push(['update']),
      name: 'SCHEDULER_CONFIG',
      body: {},
      updateIfExists: false
    });
    assert.deepEqual(res, { action: 'kept', id: 'cfg' });
    assert.deepEqual(calls, []);
  });

  it('propagates create errors instead of swallowing them', async () => {
    await assert.rejects(
      upsertByName({
        list: async () => [],
        create: async () => {
          throw new Error('boom 500');
        },
        update: async () => {},
        name: 'x',
        body: {}
      }),
      /boom 500/
    );
  });
});

describe('runInDeploymentDraft', () => {
  it('applies, deploys, and never discards on success', async () => {
    const events = [];
    const out = await runInDeploymentDraft({
      createDraft: async () => ({ _id: 'd1' }),
      discardDraft: async () => events.push('discard'),
      deploy: async (draft, name) => events.push(['deploy', draft._id, name]),
      apply: async () => {
        events.push('apply');
        return 42;
      },
      deployName: 'install'
    });
    assert.deepEqual(events, ['apply', ['deploy', 'd1', 'install']]);
    assert.deepEqual(out, { draftId: 'd1', result: 42 });
  });

  it('discards the draft and rethrows when apply fails (no half-applied state)', async () => {
    const events = [];
    await assert.rejects(
      runInDeploymentDraft({
        createDraft: async () => ({ _id: 'd2' }),
        discardDraft: async (draft) => events.push(['discard', draft._id]),
        deploy: async () => events.push('deploy'),
        apply: async () => {
          throw new Error('function create 400');
        },
        deployName: 'install'
      }),
      /function create 400/
    );
    assert.deepEqual(events, [['discard', 'd2']]);
  });

  it('explains how to clear an existing draft when creation fails', async () => {
    await assert.rejects(
      runInDeploymentDraft({
        createDraft: async () => {
          throw new Error('409 conflict');
        },
        discardDraft: async () => {},
        deploy: async () => {},
        apply: async () => {},
        deployName: 'install'
      }),
      /unpublished draft open.*discard it/s
    );
  });

  it('refuses to continue when no draft id comes back', async () => {
    await assert.rejects(
      runInDeploymentDraft({
        createDraft: async () => ({}),
        discardDraft: async () => {},
        deploy: async () => {},
        apply: async () => {},
        deployName: 'install'
      }),
      /did not return a draft _id/
    );
  });

  it('reports a failed discard alongside the original error', async () => {
    await assert.rejects(
      runInDeploymentDraft({
        createDraft: async () => ({ _id: 'd3' }),
        discardDraft: async () => {
          throw new Error('cannot delete');
        },
        deploy: async () => {},
        apply: async () => {
          throw new Error('original');
        },
        deployName: 'install'
      }),
      (err) => /original/.test(err.message) && /failed to discard draft d3: cannot delete/.test(err.message)
    );
  });
});

describe('clearDraftForFreshApp', () => {
  it('discards the auto-created draft of an app this run just created', async () => {
    const discarded = [];
    const res = await clearDraftForFreshApp({
      getDraft: async () => ({ _id: 'auto1', app: { name: 'Triggers' } }),
      discardDraft: async (d) => discarded.push(d._id),
      appWasCreatedThisRun: true
    });
    assert.deepEqual(res, { discarded: true, draftId: 'auto1' });
    assert.deepEqual(discarded, ['auto1']);
  });

  it('does nothing when there is no draft', async () => {
    const res = await clearDraftForFreshApp({
      getDraft: async () => null,
      discardDraft: async () => assert.fail('should not discard'),
      appWasCreatedThisRun: true
    });
    assert.deepEqual(res, { discarded: false, draftId: null });
  });

  it('refuses to discard a draft on a pre-existing app (may hold unpublished work)', async () => {
    await assert.rejects(
      clearDraftForFreshApp({
        getDraft: async () => ({ _id: 'user1' }),
        discardDraft: async () => assert.fail('must not discard user work'),
        appWasCreatedThisRun: false
      }),
      /already has an open deployment draft \(user1\).*will not discard it/s
    );
  });
});

describe('pollUntil', () => {
  it('returns the first truthy check result', async () => {
    let n = 0;
    const value = await pollUntil({
      check: async () => (++n < 3 ? null : { stateName: 'IDLE' }),
      label: 'cluster',
      sleep: async () => {},
      now: () => 0
    });
    assert.deepEqual(value, { stateName: 'IDLE' });
    assert.equal(n, 3);
  });

  it('times out with a clear message', async () => {
    let t = 0;
    await assert.rejects(
      pollUntil({
        check: async () => null,
        label: 'cluster scheduler-state IDLE',
        timeoutMs: 1000,
        intervalMs: 400,
        sleep: async (ms) => {
          t += ms;
        },
        now: () => t
      }),
      /Timed out after 1s waiting for cluster scheduler-state IDLE/
    );
  });
});

describe('findInstallGaps', () => {
  const expected = {
    functions: ['runScheduler', 'previewUpcomingEvents', 'getAuditHistory'],
    trigger: TRIGGER_NAME,
    values: [
      { name: 'ATLAS_CLIENT_ID', fromSecret: true },
      { name: 'SCHEDULER_CONFIG', fromSecret: false }
    ],
    secrets: ['ATLAS_CLIENT_ID']
  };

  it('returns no gaps when everything is deployed as intended', () => {
    const observed = {
      functions: [{ name: 'runScheduler' }, { name: 'previewUpcomingEvents' }, { name: 'getAuditHistory' }],
      triggers: [{ name: TRIGGER_NAME, disabled: false }],
      values: [
        { name: 'ATLAS_CLIENT_ID', from_secret: true },
        { name: 'SCHEDULER_CONFIG', from_secret: false }
      ],
      secrets: [{ name: 'ATLAS_CLIENT_ID' }]
    };
    assert.deepEqual(findInstallGaps(observed, expected), []);
  });

  it('flags missing functions, a missing trigger, and a disabled trigger', () => {
    const observed = {
      functions: [{ name: 'runScheduler' }],
      triggers: [],
      values: [],
      secrets: []
    };
    const gaps = findInstallGaps(observed, expected);
    assert.ok(gaps.includes('function "previewUpcomingEvents" is missing'));
    assert.ok(gaps.includes(`trigger "${TRIGGER_NAME}" is missing`));
    assert.ok(gaps.includes('value "ATLAS_CLIENT_ID" is missing'));
    assert.ok(gaps.includes('secret "ATLAS_CLIENT_ID" is missing'));

    const disabled = findInstallGaps(
      {
        functions: expected.functions.map((name) => ({ name })),
        triggers: [{ name: TRIGGER_NAME, disabled: true }],
        values: [],
        secrets: []
      },
      expected
    );
    assert.ok(disabled.includes(`trigger "${TRIGGER_NAME}" is disabled`));
  });

  it('catches a secret-backed value that was stored as plain text', () => {
    const gaps = findInstallGaps(
      {
        functions: expected.functions.map((name) => ({ name })),
        triggers: [{ name: TRIGGER_NAME, disabled: false }],
        values: [
          { name: 'ATLAS_CLIENT_ID', from_secret: false },
          { name: 'SCHEDULER_CONFIG', from_secret: false }
        ],
        secrets: [{ name: 'ATLAS_CLIENT_ID' }]
      },
      expected
    );
    assert.deepEqual(gaps, ['value "ATLAS_CLIENT_ID" has from_secret=false (expected true)']);
  });
});

describe('ensureRuntimeServiceAccount', () => {
  it('creates a new ORG_READ_ONLY Service Account when none exists', async () => {
    const posts = [];
    const api = {
      get: async () => ({ results: [] }),
      post: async (path, body) => {
        posts.push([path, body]);
        if (String(path).endsWith('/serviceAccounts')) return { clientId: 'mdb_sa_id_1' };
        return { secret: 'shh', expiresAt: '2027-12-11T11:51:07Z' };
      }
    };
    const res = await ensureRuntimeServiceAccount(api, 'org1');
    assert.deepEqual(res, { clientId: 'mdb_sa_id_1', secret: 'shh', expiresAt: '2027-12-11T11:51:07Z', created: true });
    assert.equal(posts[0][0], '/orgs/org1/serviceAccounts');
    assert.equal(posts[0][1].withoutInitialSecret, true);
    assert.equal(posts[0][1].secretExpiresAfterHours, undefined);
    assert.equal(posts[1][0], '/orgs/org1/serviceAccounts/mdb_sa_id_1/secrets');
    assert.equal(posts[1][1].secretExpiresAfterHours, RUNTIME_SA_SECRET_HOURS);
    assert.equal(posts[0][1].name, RUNTIME_SA_NAME);
    assert.deepEqual(posts[0][1].roles, ['ORG_READ_ONLY']);
    // Atlas rejects name/description outside this set. Parentheses are not allowed.
    const atlasText = /^[\p{L}\p{N}\-_.,' ]+$/u;
    assert.match(posts[0][1].name, atlasText);
    assert.match(posts[0][1].description, atlasText);
  });

  it('reuses an existing Service Account by name and mints a fresh secret', async () => {
    const posts = [];
    const api = {
      get: async () => ({ results: [{ name: RUNTIME_SA_NAME, clientId: 'mdb_sa_id_9', secrets: [{ id: 's1' }] }] }),
      post: async (path, body) => {
        posts.push([path, body]);
        return { secret: 'fresh' };
      }
    };
    const res = await ensureRuntimeServiceAccount(api, 'org1');
    assert.deepEqual(res, { clientId: 'mdb_sa_id_9', secret: 'fresh', expiresAt: null, created: false });
    assert.equal(posts.length, 1);
    assert.equal(posts[0][0], '/orgs/org1/serviceAccounts/mdb_sa_id_9/secrets');
  });

  it('revokes the oldest secret before minting when the 2-secret Atlas limit is reached', async () => {
    const events = [];
    const api = {
      get: async () => ({
        results: [
          {
            name: RUNTIME_SA_NAME,
            clientId: 'mdb_sa_id_9',
            secrets: [
              { id: 'newer', createdAt: '2026-12-10T12:00:00Z' },
              { id: 'older', createdAt: '2026-12-10T10:00:00Z' }
            ]
          }
        ]
      }),
      del: async (path) => {
        events.push(['del', path]);
      },
      post: async (path) => {
        events.push(['post', path]);
        return { secret: 'rotated' };
      }
    };
    const res = await ensureRuntimeServiceAccount(api, 'org1');
    assert.deepEqual(res, { clientId: 'mdb_sa_id_9', secret: 'rotated', expiresAt: null, created: false });
    assert.deepEqual(events, [
      ['del', '/orgs/org1/serviceAccounts/mdb_sa_id_9/secrets/older'],
      ['post', '/orgs/org1/serviceAccounts/mdb_sa_id_9/secrets']
    ]);
  });

  it('fails loudly if Atlas returns a Service Account without a secret', async () => {
    const api = {
      get: async () => ({ results: [] }),
      post: async (path) => (String(path).endsWith('/serviceAccounts') ? { clientId: 'mdb_sa_id_2' } : {})
    };
    await assert.rejects(ensureRuntimeServiceAccount(api, 'org1'), /Could not mint a secret/);
  });

  it('reads the expiry of the most recently used runtime secret', () => {
    const expiresAt = readActiveRuntimeSecretExpiry({
      results: [
        {
          name: RUNTIME_SA_NAME,
          secrets: [
            { expiresAt: '2027-12-11T00:00:00Z' },
            { expiresAt: '2026-12-18T11:51:07Z', lastUsedAt: '2026-12-11T13:33:02Z' }
          ]
        }
      ]
    });
    assert.equal(expiresAt, '2026-12-18T11:51:07Z');
    assert.equal(readActiveRuntimeSecretExpiry({ results: [] }), null);
    const hours = issuedLifetimeHours('2026-12-18T11:51:07Z', '2026-12-11T11:51:07Z');
    assert.ok(Math.abs(hours - 168) < 0.01);
  });
});

describe('selectProjectsForGrant', () => {
  const projects = [
    { id: 'p_state', name: 'atlas-scheduler' },
    { id: 'p_dev', name: 'dev-app' },
    { id: 'p_prod', name: 'prod-app' },
    { id: 'p_qa', name: 'qa-app' }
  ];

  it('always excludes the state project and applies name/ID exclusions case-insensitively', () => {
    const res = selectProjectsForGrant(projects, {
      stateProjectId: 'p_state',
      excludeInput: 'PROD-APP, p_qa'
    });
    assert.deepEqual(res.toGrant.map((p) => p.id), ['p_dev']);
    assert.deepEqual(res.excluded.map((p) => p.id), ['p_state', 'p_prod', 'p_qa']);
  });

  it('returns all non-state projects when exclusion list is empty', () => {
    const res = selectProjectsForGrant(projects, {
      stateProjectId: 'p_state',
      excludeInput: ''
    });
    assert.deepEqual(res.toGrant.map((p) => p.id), ['p_dev', 'p_prod', 'p_qa']);
  });
});

describe('grantServiceAccountToProjects', () => {
  it('invites the Service Account with GROUP_CLUSTER_MANAGER and treats 409 as already_assigned', async () => {
    const calls = [];
    const api = {
      post: async (path, body) => {
        calls.push([path, body]);
        if (path.includes('/p_existing/')) {
          throw new Error('Atlas v2 POST failed (409): already assigned');
        }
        if (path.includes('/p_fail/')) {
          throw new Error('Atlas v2 POST failed (403): forbidden');
        }
        return {};
      }
    };
    const results = await grantServiceAccountToProjects(api, {
      clientId: 'mdb_sa_id_1',
      projects: [
        { id: 'p_ok', name: 'dev' },
        { id: 'p_existing', name: 'qa' },
        { id: 'p_fail', name: 'locked' }
      ]
    });
    assert.deepEqual(calls[0], [
      '/groups/p_ok/serviceAccounts/mdb_sa_id_1:invite',
      { roles: ['GROUP_CLUSTER_MANAGER'] }
    ]);
    assert.equal(results[0].status, 'granted');
    assert.equal(results[1].status, 'already_assigned');
    assert.equal(results[2].status, 'failed');
    assert.match(results[2].error, /403/);
  });
});
