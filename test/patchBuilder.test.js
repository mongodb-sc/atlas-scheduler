'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildClusterPatch, buildSearchDeploymentPatch, isDedicatedCluster } = require('../src/patchBuilder');

function sampleCluster(overrides) {
  return Object.assign(
    {
      name: 'app-staging',
      stateName: 'IDLE',
      paused: false,
      clusterType: 'REPLICASET',
      backupEnabled: true,
      pitEnabled: false,
      diskSizeGB: 40,
      replicationSpecs: [
        {
          zoneName: 'Zone 1',
          regionConfigs: [
            {
              providerName: 'AWS',
              regionName: 'US_EAST_1',
              priority: 7,
              electableSpecs: {
                instanceSize: 'M10',
                nodeCount: 3,
                diskIOPS: 3000
              },
              autoScaling: {
                compute: { enabled: false }
              }
            }
          ]
        }
      ]
    },
    overrides || {}
  );
}

describe('patchBuilder', () => {
  it('identifies dedicated vs shared M0/Flex clusters', () => {
    assert.equal(isDedicatedCluster(sampleCluster()), true);
    const m0 = sampleCluster({
      replicationSpecs: [
        { regionConfigs: [{ providerName: 'TENANT', backingProviderName: 'AWS', electableSpecs: { instanceSize: 'M0' } }] }
      ]
    });
    assert.equal(isDedicatedCluster(m0), false);
  });

  it('builds pause/resume patches and detects no-ops', () => {
    const resPause = buildClusterPatch(sampleCluster({ paused: false }), { type: 'pause' });
    assert.equal(resPause.isNoOp, false);
    assert.deepEqual(resPause.patch, { paused: true });

    const resAlreadyPaused = buildClusterPatch(sampleCluster({ paused: true }), { type: 'pause' });
    assert.equal(resAlreadyPaused.isNoOp, true);

    const resResume = buildClusterPatch(sampleCluster({ paused: true }), { type: 'resume' });
    assert.equal(resResume.isNoOp, false);
    assert.deepEqual(resResume.patch, { paused: false });
  });

  it('deep-merges scale actions into replicationSpecs while preserving region metadata', () => {
    const res = buildClusterPatch(sampleCluster(), {
      type: 'scale',
      instanceSize: 'M40',
      diskSizeGB: 200,
      electableNodes: 5,
      autoScaling: { enabled: true, minInstanceSize: 'M20', maxInstanceSize: 'M60' }
    });

    assert.equal(res.isNoOp, false);
    assert.equal(res.patch.diskSizeGB, 200);
    const rc = res.patch.replicationSpecs[0].regionConfigs[0];
    assert.equal(rc.providerName, 'AWS');
    assert.equal(rc.regionName, 'US_EAST_1');
    assert.equal(rc.priority, 7);
    assert.equal(rc.electableSpecs.instanceSize, 'M40');
    assert.equal(rc.electableSpecs.nodeCount, 5);
    assert.equal(rc.autoScaling.compute.enabled, true);
    assert.equal(rc.autoScaling.compute.minInstanceSize, 'M20');
    assert.equal(rc.autoScaling.compute.maxInstanceSize, 'M60');
  });

  it('disabling compute autoscaling also disables scale-down, since Atlas rejects enabled=false with scaleDownEnabled=true', () => {
    const cluster = {
      name: 'test-m10',
      stateName: 'IDLE',
      replicationSpecs: [
        {
          regionConfigs: [
            {
              regionName: 'AP_SOUTH_1',
              electableSpecs: { instanceSize: 'M10', nodeCount: 3 },
              autoScaling: {
                compute: { enabled: true, scaleDownEnabled: true, minInstanceSize: 'M10', maxInstanceSize: 'M30' },
                diskGB: { enabled: false }
              }
            }
          ]
        }
      ]
    };
    const res = buildClusterPatch(cluster, { type: 'scale', instanceSize: 'M10', autoScaling: { enabled: false } });
    assert.equal(res.isNoOp, false);
    const compute = res.patch.replicationSpecs[0].regionConfigs[0].autoScaling.compute;
    assert.equal(compute.enabled, false);
    assert.equal(compute.scaleDownEnabled, false);
    assert.equal(compute.minInstanceSize, undefined, 'Atlas rejects minInstanceSize while scale down is disabled');
    assert.equal(compute.maxInstanceSize, undefined, 'Atlas rejects maxInstanceSize while auto-scaling is disabled');
  });

  it('detects no-op when scale matches current cluster tier', () => {
    const res = buildClusterPatch(sampleCluster(), { type: 'scale', instanceSize: 'M10' });
    assert.equal(res.isNoOp, true);
  });

  it('strips read-only effective* specs, 0-node analytics/readOnly specs, and STANDARD diskIOPS on scale', () => {
    const liveCluster = {
      name: 'test-m10',
      replicationSpecs: [
        {
          id: 'rep1',
          zoneId: 'z1',
          zoneName: 'Zone 1',
          regionConfigs: [
            {
              providerName: 'AWS',
              regionName: 'AP_SOUTH_1',
              priority: 7,
              electableSpecs: { instanceSize: 'M10', nodeCount: 3, diskIOPS: 3000, diskSizeGB: 10, ebsVolumeType: 'STANDARD' },
              readOnlySpecs: { instanceSize: 'M10', nodeCount: 0, diskIOPS: 3000, diskSizeGB: 10, ebsVolumeType: 'STANDARD' },
              analyticsSpecs: { instanceSize: 'M10', nodeCount: 0, diskIOPS: 3000, diskSizeGB: 10, ebsVolumeType: 'STANDARD' },
              effectiveElectableSpecs: { instanceSize: 'M10', nodeCount: 3 },
              effectiveReadOnlySpecs: { instanceSize: 'M10', nodeCount: 0 },
              effectiveAnalyticsSpecs: { instanceSize: 'M10', nodeCount: 0 }
            }
          ]
        }
      ]
    };
    const res = buildClusterPatch(liveCluster, { type: 'scale', instanceSize: 'M20' });
    assert.equal(res.isNoOp, false);
    const spec = res.patch.replicationSpecs[0];
    assert.equal(spec.id, undefined);
    assert.equal(spec.zoneId, undefined);
    const rc = spec.regionConfigs[0];
    assert.equal(rc.electableSpecs.instanceSize, 'M20');
    assert.equal(rc.electableSpecs.diskIOPS, undefined);
    // Atlas rejected diskSizeGB on a tier change (live test, 2026-12-11). Only send what changes.
    assert.equal(rc.electableSpecs.diskSizeGB, undefined);
    assert.equal(rc.electableSpecs.ebsVolumeType, undefined);
    assert.deepEqual(Object.keys(rc.electableSpecs).sort(), ['instanceSize', 'nodeCount']);
    assert.equal(rc.autoScaling, undefined, 'autoScaling is not re-sent unless the action changes it');
    assert.equal(rc.readOnlySpecs, undefined);
    assert.equal(rc.analyticsSpecs, undefined);
    assert.equal(rc.effectiveElectableSpecs, undefined);
    assert.equal(rc.effectiveReadOnlySpecs, undefined);
    assert.equal(rc.effectiveAnalyticsSpecs, undefined);
  });

  it('builds dot-path arbitrary patch payloads', () => {
    const res = buildClusterPatch(sampleCluster(), {
      type: 'patch',
      fields: { pitEnabled: true, 'biConnector.enabled': true, 'biConnector.readPreference': 'secondary' }
    });
    assert.equal(res.isNoOp, false);
    assert.equal(res.patch.pitEnabled, true);
    assert.deepEqual(res.patch.biConnector, { enabled: true, readPreference: 'secondary' });
  });

  it('scales only the analytics tier without changing the electable tier', () => {
    const c = sampleCluster(); // M10 electable
    c.replicationSpecs[0].regionConfigs[0].analyticsSpecs = { instanceSize: 'M20', nodeCount: 2 };
    const res = buildClusterPatch(c, { type: 'scale', analyticsInstanceSize: 'M40' });
    assert.equal(res.isNoOp, false);
    const rc = res.patch.replicationSpecs[0].regionConfigs[0];
    assert.equal(rc.electableSpecs.instanceSize, 'M10');
    assert.equal(rc.analyticsSpecs.instanceSize, 'M40');
    assert.equal(rc.analyticsSpecs.nodeCount, 2);
    assert.deepEqual(res.diff['analyticsInstanceSize.US_EAST_1'], { before: 'M20', after: 'M40' });
    assert.equal(res.diff['instanceSize.US_EAST_1'], undefined);
  });

  it('scales electable and analytics tiers relatively by step count and clamps at M10', () => {
    const c = sampleCluster(); // M10 electable
    c.replicationSpecs[0].regionConfigs[0].analyticsSpecs = { instanceSize: 'M30', nodeCount: 1 };

    const up = buildClusterPatch(c, { type: 'scale', tierDelta: 2 });
    assert.equal(up.isNoOp, false);
    assert.equal(up.patch.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize, 'M30');
    assert.equal(up.patch.replicationSpecs[0].regionConfigs[0].analyticsSpecs.instanceSize, 'M30');

    const anDown = buildClusterPatch(c, { type: 'scale', analyticsTierDelta: -1 });
    assert.equal(anDown.isNoOp, false);
    assert.equal(anDown.patch.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize, 'M10');
    assert.equal(anDown.patch.replicationSpecs[0].regionConfigs[0].analyticsSpecs.instanceSize, 'M20');

    // Clamping at M10: M20 - 5 tiers -> M10 (not FLEX/M5/M0)
    c.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize = 'M20';
    const clampDown = buildClusterPatch(c, { type: 'scale', tierDelta: -5 });
    assert.equal(clampDown.isNoOp, false);
    assert.equal(clampDown.patch.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize, 'M10');
  });

  it('scales symmetric sharded clusters uniformly across all shards (no asymmetric scaling)', () => {
    const sharded = sampleCluster();
    sharded.clusterType = 'SHARDED';
    sharded.replicationSpecs.push(JSON.parse(JSON.stringify(sharded.replicationSpecs[0])));
    const res = buildClusterPatch(sharded, { type: 'scale', tierDelta: 1 });
    assert.equal(res.isNoOp, false);
    assert.equal(res.patch.replicationSpecs.length, 2);
    assert.equal(res.patch.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize, 'M20');
    assert.equal(res.patch.replicationSpecs[1].regionConfigs[0].electableSpecs.instanceSize, 'M20');
  });

  it('builds search deployment patches for absolute, relative, and node-count scaling', () => {
    const dep = { specs: [{ instanceSize: 'S20_HIGHCPU_NVME', nodeCount: 2 }] };
    const up = buildSearchDeploymentPatch(dep, { type: 'scale', searchTierDelta: 2, searchNodes: 4 });
    assert.equal(up.isNoOp, false);
    assert.deepEqual(up.patch, { specs: [{ instanceSize: 'S40_HIGHCPU_NVME', nodeCount: 4 }] });

    const noop = buildSearchDeploymentPatch(dep, { type: 'scale', searchInstanceSize: 'S20_HIGHCPU_NVME', searchNodes: 2 });
    assert.equal(noop.isNoOp, true);
  });
});
