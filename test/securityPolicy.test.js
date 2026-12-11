'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  validateActionAgainstPolicy,
  isProtectedCluster,
  redactSecrets
} = require('../src/securityPolicy');
const { DEFAULT_CONFIG } = require('../src/constants');

describe('securityPolicy', () => {
  it('blocks destructive/security-sensitive patch fields by default', () => {
    const r1 = validateActionAgainstPolicy(
      { type: 'patch', fields: { terminationProtectionEnabled: false } },
      DEFAULT_CONFIG
    );
    assert.equal(r1.allowed, false);

    const r2 = validateActionAgainstPolicy(
      { type: 'patch', fields: { backupEnabled: false } },
      DEFAULT_CONFIG
    );
    assert.equal(r2.allowed, false);

    const r3 = validateActionAgainstPolicy(
      { type: 'patch', fields: { backupEnabled: true, pitEnabled: true } },
      DEFAULT_CONFIG
    );
    assert.equal(r3.allowed, true);
  });

  it('enforces maxInstanceSize and maxDiskSizeGB spend caps', () => {
    const tooBig = validateActionAgainstPolicy(
      { type: 'scale', instanceSize: 'M200' },
      DEFAULT_CONFIG
    );
    assert.equal(tooBig.allowed, false);

    const tooMuchDisk = validateActionAgainstPolicy(
      { type: 'scale', instanceSize: 'M40', diskSizeGB: 4096 },
      DEFAULT_CONFIG
    );
    assert.equal(tooMuchDisk.allowed, false);

    const ok = validateActionAgainstPolicy(
      { type: 'scale', instanceSize: 'M40', diskSizeGB: 200 },
      DEFAULT_CONFIG
    );
    assert.equal(ok.allowed, true);

    const anTooBig = validateActionAgainstPolicy(
      { type: 'scale', analyticsInstanceSize: 'M200' },
      DEFAULT_CONFIG
    );
    assert.equal(anTooBig.allowed, false);

    const clusterM60 = {
      replicationSpecs: [
        {
          regionConfigs: [
            {
              regionName: 'US_EAST_1',
              electableSpecs: { instanceSize: 'M60', nodeCount: 3 },
              analyticsSpecs: { instanceSize: 'M60', nodeCount: 1 }
            }
          ]
        }
      ]
    };
    // M60 + 2 -> M100 > M80 cap
    assert.equal(
      validateActionAgainstPolicy({ type: 'scale', tierDelta: 2 }, DEFAULT_CONFIG, clusterM60).allowed,
      false
    );
    // M60 + 1 -> M80 <= M80 cap
    assert.equal(
      validateActionAgainstPolicy({ type: 'scale', tierDelta: 1 }, DEFAULT_CONFIG, clusterM60).allowed,
      true
    );
    // Analytics M60 + 2 -> M100 > M80 cap
    assert.equal(
      validateActionAgainstPolicy({ type: 'scale', analyticsTierDelta: 2 }, DEFAULT_CONFIG, clusterM60).allowed,
      false
    );
  });

  it('detects protected production clusters via protectedTags', () => {
    const prodCluster = {
      tags: [{ key: 'environment', value: 'production' }]
    };
    const devCluster = {
      tags: [{ key: 'environment', value: 'dev' }]
    };
    assert.equal(isProtectedCluster(prodCluster, DEFAULT_CONFIG), true);
    assert.equal(isProtectedCluster(devCluster, DEFAULT_CONFIG), false);
  });

  it('redacts secrets and authorization tokens from objects and strings', () => {
    const dirty = {
      Authorization: 'Bearer super-secret-token',
      clientSecret: 'my-secret',
      nested: { webhookUrl: 'https://hooks.slack.com/services/T00/B00/XXXX', safe: 'ok' }
    };
    const clean = redactSecrets(dirty);
    assert.equal(clean.Authorization, '[REDACTED]');
    assert.equal(clean.clientSecret, '[REDACTED]');
    assert.equal(clean.nested.webhookUrl, '[REDACTED]');
    assert.equal(clean.nested.safe, 'ok');
  });
});
