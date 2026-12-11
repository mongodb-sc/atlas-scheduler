'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeTimezone,
  getOffsetMinutes,
  utcToLocalParts,
  localToUtcDate,
  isSupportedTimezone
} = require('../src/timezone');

describe('timezone (pure-JS, no Intl)', () => {
  it('defaults to UTC when empty or undefined', () => {
    assert.equal(normalizeTimezone(undefined), 'UTC');
    assert.equal(normalizeTimezone(''), 'UTC');
    assert.equal(getOffsetMinutes(new Date('2026-06-15T12:00:00Z'), 'UTC'), 0);
  });

  it('parses fixed UTC offsets using Atlas-safe dot or colon syntax', () => {
    assert.equal(getOffsetMinutes(new Date('2026-01-10T00:00:00Z'), 'UTC+05.30'), 330);
    assert.equal(getOffsetMinutes(new Date('2026-01-10T00:00:00Z'), 'UTC-08.00'), -480);
    assert.equal(getOffsetMinutes(new Date('2026-01-10T00:00:00Z'), 'UTC+05:30'), 330);
    assert.equal(getOffsetMinutes(new Date('2026-01-10T00:00:00Z'), 'UTC+0'), 0);
  });

  it('handles IANA zones encoded with underscores (Atlas-safe) and DST transitions', () => {
    assert.equal(isSupportedTimezone('America_New_York'), true);
    assert.equal(isSupportedTimezone('America/New_York'), true);
    assert.equal(isSupportedTimezone('Asia_Kolkata'), true);
    assert.equal(isSupportedTimezone('Mars_Olympus'), false);

    // Winter (EST = UTC-5 = -300)
    assert.equal(getOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'America_New_York'), -300);
    // Summer (EDT = UTC-4 = -240)
    assert.equal(getOffsetMinutes(new Date('2026-07-15T12:00:00Z'), 'America_New_York'), -240);

    // Europe_London: Winter GMT (0), Summer BST (+60)
    assert.equal(getOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'Europe_London'), 0);
    assert.equal(getOffsetMinutes(new Date('2026-07-15T12:00:00Z'), 'Europe_London'), 60);

    // Asia_Kolkata: No DST (+330 year-round)
    assert.equal(getOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'Asia_Kolkata'), 330);
    assert.equal(getOffsetMinutes(new Date('2026-07-15T12:00:00Z'), 'Asia_Kolkata'), 330);
  });

  it('converts UTC Date to local parts accurately', () => {
    const parts = utcToLocalParts(new Date('2026-07-15T12:30:00Z'), 'America_New_York');
    assert.equal(parts.year, 2026);
    assert.equal(parts.month, 7);
    assert.equal(parts.day, 15);
    assert.equal(parts.hour, 8);
    assert.equal(parts.minute, 30);
    assert.equal(parts.dayOfWeek, 3); // Wednesday
  });

  it('converts local date/time to UTC Date accurately', () => {
    const utc = localToUtcDate({ year: 2026, month: 12, day: 25, hour: 8, minute: 0 }, 'America_New_York');
    assert.equal(utc.toISOString(), '2026-12-25T13:00:00.000Z');

    const utcIst = localToUtcDate({ year: 2026, month: 12, day: 25, hour: 10, minute: 30 }, 'Asia_Kolkata');
    assert.equal(utcIst.toISOString(), '2026-12-25T05:00:00.000Z');
  });
});

describe('script-facing timezone exports', () => {
  it('exposes isSupportedTimezone for installer and upgrader prompts (regression: parseTimezone was undefined)', () => {
    const tz = require('../src/timezone');
    assert.equal(typeof tz.isSupportedTimezone, 'function');
    assert.equal(tz.parseTimezone, undefined);
    assert.equal(tz.isSupportedTimezone('Asia_Kolkata'), true);
    assert.equal(tz.isSupportedTimezone('UTC'), true);
    assert.equal(tz.isSupportedTimezone('Mars/Base'), false);
  });
});
