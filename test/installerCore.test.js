'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  intersectAppAndM0Regions,
  findNearestM0Region,
  resolveRegionOverride,
  mergeConfigNonDestructively,
  computeUpgradePlan,
  extractRegionOutboundIps,
  buildBulkAccessListEntries
} = require('../src/installerCore');

describe('installerCore', () => {
  it('intersects App Services regions with M0-eligible regions', () => {
    const appRegions = [
      { id: 'azure-eastus2', cloud_provider: 'azure', name: 'East US 2' },
      { id: 'azure-southeastasia', cloud_provider: 'azure', name: 'Southeast Asia' }
    ];
    const m0AtlasRegions = ['US_EAST_2', 'EUROPE_WEST'];
    const result = intersectAppAndM0Regions(appRegions, 'AZURE', m0AtlasRegions);

    assert.equal(result.m0Supported.length, 1);
    assert.equal(result.m0Supported[0].id, 'azure-eastus2');
    assert.equal(result.m0Supported[0].atlasRegion, 'US_EAST_2');

    assert.equal(result.nonM0Supported.length, 1);
    assert.equal(result.nonM0Supported[0].id, 'azure-southeastasia');
  });

  it('finds nearest M0 region in the same cloud provider when chosen region lacks M0', () => {
    const nearest = findNearestM0Region('AZURE', 'SOUTHEAST_ASIA', ['US_EAST_2', 'EUROPE_WEST', 'EAST_ASIA']);
    assert.equal(nearest.atlasRegion, 'EAST_ASIA');
    assert.ok(nearest.distanceKm >= 0);
  });

  it('merges new default config keys without overwriting existing user values', () => {
    const existing = {
      dryRun: false,
      windowMinutes: 5,
      excludedProjectIds: ['proj123'],
      maxInstanceSize: 'M140'
    };
    const defaults = {
      dryRun: true,
      windowMinutes: 15,
      excludedProjectIds: [],
      maxInstanceSize: 'M80',
      newFeatureFlagInV2: true,
      nestedObj: { a: 1, b: 2 }
    };

    const { merged, addedKeys } = mergeConfigNonDestructively(existing, defaults);
    assert.equal(merged.dryRun, false);
    assert.equal(merged.windowMinutes, 5);
    assert.deepEqual(merged.excludedProjectIds, ['proj123']);
    assert.equal(merged.maxInstanceSize, 'M140');
    assert.equal(merged.newFeatureFlagInV2, true);
    assert.deepEqual(merged.nestedObj, { a: 1, b: 2 });
    assert.ok(addedKeys.includes('newFeatureFlagInV2'));
    assert.ok(!addedKeys.includes('dryRun'));
  });

  it('computes a non-destructive upgrade plan from v1.0.0 to v1.1.0', () => {
    const plan = computeUpgradePlan({
      currentVersion: '1.0.0',
      targetVersion: '1.1.0',
      existingFunctions: ['runScheduler', 'previewUpcomingEvents'],
      targetFunctions: ['runScheduler', 'previewUpcomingEvents', 'getAuditHistory'],
      existingConfig: { dryRun: false },
      defaultConfig: { dryRun: true, maxDiskSizeGB: 2048 }
    });

    assert.equal(plan.fromVersion, '1.0.0');
    assert.equal(plan.toVersion, '1.1.0');
    assert.deepEqual(plan.functionsToCreate, ['getAuditHistory']);
    assert.deepEqual(plan.functionsToUpdate, ['runScheduler', 'previewUpcomingEvents']);
    assert.deepEqual(plan.addedConfigKeys, ['maxDiskSizeGB']);
    assert.equal(plan.touchesSecrets, false);
    assert.equal(plan.touchesStateCluster, false);
  });

  it('extracts outbound IPs filtered strictly to the selected App Services region', () => {
    const sample = {
      outbound: {
        aws: {
          'us-east-1': ['1.1.1.1', '2.2.2.2'],
          'ap-south-1': ['3.3.3.3', '4.4.4.4']
        }
      }
    };
    const res = extractRegionOutboundIps(sample, 'aws-ap-south-1');
    assert.equal(res.matchedRegion, 'ap-south-1');
    assert.deepEqual(res.ips, ['3.3.3.3', '4.4.4.4']);
    assert.deepEqual(buildBulkAccessListEntries(res.ips), [
      { ipAddress: '3.3.3.3' },
      { ipAddress: '4.4.4.4' }
    ]);
  });

  it('never falls back to other regions when the selected region has no IPs', () => {
    const sample = {
      outbound: { aws: { 'us-east-1': ['1.1.1.1'] } }
    };
    const res = extractRegionOutboundIps(sample, 'aws-ap-south-1');
    assert.equal(res.matchedRegion, null);
    assert.deepEqual(res.ips, []);
  });
});

describe('resolveRegionOverride', () => {
  const m0 = [
    { id: 'aws-us-east-1', atlasRegion: 'US_EAST_1' },
    { id: 'aws-ap-south-1', atlasRegion: 'AP_SOUTH_1' }
  ];
  it('matches by App Services id', () => {
    assert.equal(resolveRegionOverride('aws-ap-south-1', m0).atlasRegion, 'AP_SOUTH_1');
  });
  it('matches by Atlas region name, case-insensitive', () => {
    assert.equal(resolveRegionOverride('ap_south_1', m0).id, 'aws-ap-south-1');
  });
  it('throws instead of silently defaulting to the first region', () => {
    assert.throws(() => resolveRegionOverride('aws-eu-west-1', m0), /not an M0-supported region.*aws-us-east-1/);
  });
  it('throws on an empty override', () => {
    assert.throws(() => resolveRegionOverride('   ', m0), /SCHEDULER_REGION is empty/);
  });
});
