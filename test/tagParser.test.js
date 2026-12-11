'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseClusterTags } = require('../src/tagParser');

describe('tagParser', () => {
  it('parses control tags and inline recurring pause/resume/scale/patch rules', () => {
    const tags = [
      { key: 'environment', value: 'staging' },
      { key: 'sched_tz', value: 'America_New_York' },
      { key: 'sched_dry_run', value: 'true' },
      { key: 'sched_night_off', value: 'MON-FRI 20.00@pause' },
      { key: 'sched_morning_on', value: 'MON-FRI 07.30@resume' },
      { key: 'sched_peak', value: 'DAILY 09.00@scale M40;disk 200;iops 3000;autoscale M20-M60' },
      { key: 'sched_pit', value: 'DOM 1+15 02.00@patch backupEnabled true;pitEnabled true' }
    ];

    const parsed = parseClusterTags(tags, {});
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.timezone, 'America_New_York');
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.rules.length, 4);

    const nightRule = parsed.rules.find((r) => r.name === 'night_off');
    assert.equal(nightRule.schedule.type, 'DOW');
    assert.deepEqual(nightRule.schedule.daysOfWeek, [1, 2, 3, 4, 5]);
    assert.equal(nightRule.schedule.hour, 20);
    assert.equal(nightRule.schedule.minute, 0);
    assert.equal(nightRule.action.type, 'pause');

    const peakRule = parsed.rules.find((r) => r.name === 'peak');
    assert.equal(peakRule.schedule.type, 'DAILY');
    assert.equal(peakRule.action.type, 'scale');
    assert.equal(peakRule.action.instanceSize, 'M40');
    assert.equal(peakRule.action.diskSizeGB, 200);
    assert.equal(peakRule.action.diskIOPS, 3000);
    assert.deepEqual(peakRule.action.autoScaling, { enabled: true, minInstanceSize: 'M20', maxInstanceSize: 'M60' });

    const pitRule = parsed.rules.find((r) => r.name === 'pit');
    assert.equal(pitRule.schedule.type, 'DOM');
    assert.deepEqual(pitRule.schedule.daysOfMonth, [1, 15]);
    assert.equal(pitRule.action.type, 'patch');
    assert.deepEqual(pitRule.action.fields, { backupEnabled: true, pitEnabled: true });
  });

  it('parses ONCE one-time schedule rules with optional timezone', () => {
    const tags = [
      { key: 'sched_launch', value: 'ONCE 2026-12-25 06.15 UTC@scale M60;nodes 5;ro 2;analytics 1' }
    ];
    const parsed = parseClusterTags(tags, {});
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.rules.length, 1);
    const rule = parsed.rules[0];
    assert.equal(rule.schedule.type, 'ONCE');
    assert.equal(rule.schedule.year, 2026);
    assert.equal(rule.schedule.month, 12);
    assert.equal(rule.schedule.day, 25);
    assert.equal(rule.schedule.hour, 6);
    assert.equal(rule.schedule.minute, 15);
    assert.equal(rule.schedule.timezone, 'UTC');
    assert.equal(rule.action.electableNodes, 5);
    assert.equal(rule.action.readOnlyNodes, 2);
    assert.equal(rule.action.analyticsNodes, 1);
  });

  it('expands sched_preset profiles and @preset patch references', () => {
    const presets = {
      weekday_dev: {
        type: 'profile',
        rules: [
          { name: 'dev_pause', when: 'MON-FRI 19.00', action: 'pause' },
          { name: 'dev_resume', when: 'MON-FRI 08.00', action: 'resume' }
        ]
      },
      black_friday: {
        type: 'patch',
        payload: { backupEnabled: true, pitEnabled: true }
      }
    };
    const tags = [
      { key: 'sched_preset', value: 'weekday_dev' },
      { key: 'sched_bf', value: 'ONCE 2026-11-27 00.00@preset black_friday' }
    ];

    const parsed = parseClusterTags(tags, presets);
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.rules.length, 3);
    const bf = parsed.rules.find((r) => r.name === 'bf');
    assert.equal(bf.action.type, 'preset');
    assert.deepEqual(bf.action.payload, { backupEnabled: true, pitEnabled: true });
  });

  it('collects warnings for malformed tags without throwing', () => {
    const tags = [
      { key: 'sched_tz', value: 'Invalid_Zone' },
      { key: 'sched_bad1', value: 'MISSING_AT_SYMBOL' },
      { key: 'sched_bad2', value: 'MON-FRI 25.99@pause' },
      { key: 'sched_bad3', value: 'DAILY 10.00@preset unknown_preset' },
      { key: 'sched_good', value: 'DAILY 08.00@resume' }
    ];

    const parsed = parseClusterTags(tags, {});
    assert.equal(parsed.timezone, 'UTC');
    assert.equal(parsed.rules.length, 1);
    assert.equal(parsed.rules[0].name, 'good');
    assert.ok(parsed.warnings.length >= 4);
  });

  it('respects sched_enabled=false kill switch', () => {
    const tags = [
      { key: 'sched_enabled', value: 'false' },
      { key: 'sched_night', value: 'DAILY 22.00@pause' }
    ];
    const parsed = parseClusterTags(tags, {});
    assert.equal(parsed.enabled, false);
  });

  it('parses relative tier scaling (+N/-N, up/down) and analytics-only tier scaling', () => {
    const tags = [
      { key: 'sched_rel_up', value: 'DAILY 08.00@scale +2' },
      { key: 'sched_rel_down', value: 'DAILY 20.00@scale -1' },
      { key: 'sched_word_up', value: 'MON 09.00@scale up 3' },
      { key: 'sched_word_down', value: 'FRI 18.00@scale down' },
      { key: 'sched_an_abs', value: 'DAILY 06.00@scale analytics_tier M40' },
      { key: 'sched_an_rel', value: 'DAILY 18.00@scale analytics -1' },
      { key: 'sched_an_word', value: 'SAT 02.00@scale analytics_tier up 2' },
      { key: 'sched_bad_zero', value: 'DAILY 12.00@scale +0' }
    ];
    const parsed = parseClusterTags(tags, {});
    assert.equal(parsed.warnings.length, 1);
    const byName = {};
    parsed.rules.forEach((r) => { byName[r.name] = r.action; });
    assert.equal(byName.rel_up.tierDelta, 2);
    assert.equal(byName.rel_down.tierDelta, -1);
    assert.equal(byName.word_up.tierDelta, 3);
    assert.equal(byName.word_down.tierDelta, -1);
    assert.equal(byName.an_abs.analyticsInstanceSize, 'M40');
    assert.equal(byName.an_abs.instanceSize, undefined);
    assert.equal(byName.an_rel.analyticsTierDelta, -1);
    assert.equal(byName.an_word.analyticsTierDelta, 2);
  });

  it('parses snooze_until, per-cluster min/max tier bounds, and search node scaling tags', () => {
    const tags = [
      { key: 'sched_tz', value: 'Asia_Kolkata' },
      { key: 'sched_snooze_until', value: '2026-12-26 00.00' },
      { key: 'sched_min_tier', value: 'M20' },
      { key: 'sched_max_tier', value: 'M60' },
      { key: 'sched_analytics_min_tier', value: 'M10' },
      { key: 'sched_analytics_max_tier', value: 'M40' },
      { key: 'sched_s_abs', value: 'DAILY 08.00@scale search S30_HIGHCPU_NVME;search_nodes 4' },
      { key: 'sched_s_rel', value: 'DAILY 20.00@scale search down 1' }
    ];
    const parsed = parseClusterTags(tags, {});
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.snoozeUntil.year, 2026);
    assert.equal(parsed.snoozeUntil.day, 26);
    assert.deepEqual(parsed.bounds, {
      minTier: 'M20',
      maxTier: 'M60',
      analyticsMinTier: 'M10',
      analyticsMaxTier: 'M40'
    });
    const byName = {};
    parsed.rules.forEach((r) => { byName[r.name] = r.action; });
    assert.equal(byName.s_abs.searchInstanceSize, 'S30_HIGHCPU_NVME');
    assert.equal(byName.s_abs.searchNodes, 4);
    assert.equal(byName.s_rel.searchTierDelta, -1);
  });
});
