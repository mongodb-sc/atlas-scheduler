'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  getEvaluationWindow,
  evaluateRulesForWindow,
  resolveConflicts,
  generateUpcomingEvents
} = require('../src/scheduleEvaluator');

describe('scheduleEvaluator', () => {
  it('computes aligned discrete evaluation buckets', () => {
    // 08:07 UTC with 15-min window -> [08:00, 08:15)
    const win = getEvaluationWindow(new Date('2026-12-10T08:07:32Z'), 15);
    assert.equal(win.windowStart.toISOString(), '2026-12-10T08:00:00.000Z');
    assert.equal(win.windowEnd.toISOString(), '2026-12-10T08:15:00.000Z');
    assert.equal(win.bucketKey, '2026-12-10T08:00');
  });

  it('matches recurring DOW and ONCE rules inside the current bucket', () => {
    const rules = [
      {
        name: 'morning_scale',
        source: 'tag:sched_morning_scale',
        schedule: { type: 'DOW', daysOfWeek: [4], hour: 8, minute: 5 }, // Thursday
        action: { type: 'scale', instanceSize: 'M30' }
      },
      {
        name: 'evening_pause',
        source: 'tag:sched_evening_pause',
        schedule: { type: 'DAILY', hour: 20, minute: 0 },
        action: { type: 'pause' }
      }
    ];
    // 2026-12-10 is Thursday
    const win = getEvaluationWindow(new Date('2026-12-10T08:02:00Z'), 15);
    const matched = evaluateRulesForWindow(rules, win, 'UTC');
    assert.equal(matched.length, 1);
    assert.equal(matched[0].name, 'morning_scale');
  });

  it('gives ONCE rules precedence over recurring rules and inline tags over presets', () => {
    const matched = [
      {
        name: 'preset_scale',
        source: 'preset:weekday',
        isPreset: true,
        schedule: { type: 'DAILY', hour: 8, minute: 0 },
        action: { type: 'scale', instanceSize: 'M20' }
      },
      {
        name: 'tag_scale',
        source: 'tag:sched_tag_scale',
        isPreset: false,
        schedule: { type: 'DAILY', hour: 8, minute: 0 },
        action: { type: 'scale', instanceSize: 'M30' }
      },
      {
        name: 'once_scale',
        source: 'tag:sched_once_scale',
        isPreset: false,
        schedule: { type: 'ONCE', year: 2026, month: 12, day: 10, hour: 8, minute: 0 },
        action: { type: 'scale', instanceSize: 'M60' }
      }
    ];

    const resolved = resolveConflicts(matched);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].name, 'once_scale');
    assert.equal(resolved[0].action.instanceSize, 'M60');
  });

  it('generates chronological upcoming events for the next 7 days', () => {
    const rules = [
      {
        name: 'night_off',
        source: 'tag:sched_night_off',
        schedule: { type: 'MON-FRI', daysOfWeek: [1, 2, 3, 4, 5], hour: 20, minute: 0 },
        action: { type: 'pause' }
      },
      {
        name: 'one_time_boost',
        source: 'tag:sched_one_time_boost',
        schedule: { type: 'ONCE', year: 2026, month: 12, day: 12, hour: 10, minute: 0 },
        action: { type: 'scale', instanceSize: 'M50' }
      }
    ];
    // Fix schedule type to DOW
    rules[0].schedule.type = 'DOW';

    const from = new Date('2026-12-10T00:00:00Z');
    const events = generateUpcomingEvents(rules, from, 7, 'UTC');
    // 5 weekdays (Thu 10, Fri 11, Mon 14, Tue 15, Wed 16) + 1 ONCE (Sat 12) = 6 events
    assert.equal(events.length, 6);
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i].timestampUtc.getTime() >= events[i - 1].timestampUtc.getTime());
    }
  });
});
