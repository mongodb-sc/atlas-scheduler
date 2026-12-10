'use strict';

// Pure-JS timezone & DST engine (zero Intl dependency for Atlas Functions compatibility)

function nthWeekdayOfMonthUtc(year, month1, weekday0, nth, hourUtc) {
  // month1: 1..12, weekday0: 0(Sun)..6(Sat), nth: 1..5 or -1 (last)
  if (nth > 0) {
    const firstDow = new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay();
    const diff = (weekday0 - firstDow + 7) % 7;
    const day = 1 + diff + (nth - 1) * 7;
    return Date.UTC(year, month1 - 1, day, hourUtc, 0, 0);
  }
  // last weekday of month
  const lastDate = new Date(Date.UTC(year, month1, 0));
  const lastDay = lastDate.getUTCDate();
  const lastDow = lastDate.getUTCDay();
  const diff = (lastDow - weekday0 + 7) % 7;
  const day = lastDay - diff;
  return Date.UTC(year, month1 - 1, day, hourUtc, 0, 0);
}

// DST rule calculators return true if utcMs is within DST
const DST_RULES = {
  // US/Canada: 2nd Sunday March 02:00 local -> 1st Sunday Nov 02:00 local
  US: function (utcMs, stdOffsetMin) {
    const y = new Date(utcMs).getUTCFullYear();
    const startUtc = nthWeekdayOfMonthUtc(y, 3, 0, 2, 2) - stdOffsetMin * 60000;
    const endUtc = nthWeekdayOfMonthUtc(y, 11, 0, 1, 2) - (stdOffsetMin + 60) * 60000;
    return utcMs >= startUtc && utcMs < endUtc;
  },
  // EU/UK: Last Sunday March 01:00 UTC -> Last Sunday October 01:00 UTC
  EU: function (utcMs) {
    const y = new Date(utcMs).getUTCFullYear();
    const startUtc = nthWeekdayOfMonthUtc(y, 3, 0, -1, 1);
    const endUtc = nthWeekdayOfMonthUtc(y, 10, 0, -1, 1);
    return utcMs >= startUtc && utcMs < endUtc;
  },
  // Australia (Sydney/Melbourne): 1st Sunday Oct 02:00 local -> 1st Sunday Apr 03:00 local (southern hemisphere)
  AU: function (utcMs, stdOffsetMin) {
    const y = new Date(utcMs).getUTCFullYear();
    const endUtc = nthWeekdayOfMonthUtc(y, 4, 0, 1, 3) - (stdOffsetMin + 60) * 60000;
    const startUtc = nthWeekdayOfMonthUtc(y, 10, 0, 1, 2) - stdOffsetMin * 60000;
    return utcMs >= startUtc || utcMs < endUtc;
  }
};

// Curated IANA zones (underscore-normalized for Atlas resource tag compatibility)
const IANA_ZONES = {
  UTC: { std: 0, dst: null },
  GMT: { std: 0, dst: null },
  America_New_York: { std: -300, dst: 'US' },
  America_Chicago: { std: -360, dst: 'US' },
  America_Denver: { std: -420, dst: 'US' },
  America_Los_Angeles: { std: -480, dst: 'US' },
  America_Toronto: { std: -300, dst: 'US' },
  America_Vancouver: { std: -480, dst: 'US' },
  America_Phoenix: { std: -420, dst: null },
  America_Sao_Paulo: { std: -180, dst: null },
  Europe_London: { std: 0, dst: 'EU' },
  Europe_Dublin: { std: 0, dst: 'EU' },
  Europe_Paris: { std: 60, dst: 'EU' },
  Europe_Berlin: { std: 60, dst: 'EU' },
  Europe_Frankfurt: { std: 60, dst: 'EU' },
  Europe_Amsterdam: { std: 60, dst: 'EU' },
  Europe_Zurich: { std: 60, dst: 'EU' },
  Europe_Stockholm: { std: 60, dst: 'EU' },
  Asia_Dubai: { std: 240, dst: null },
  Asia_Kolkata: { std: 330, dst: null },
  Asia_Calcutta: { std: 330, dst: null },
  Asia_Singapore: { std: 480, dst: null },
  Asia_Hong_Kong: { std: 480, dst: null },
  Asia_Tokyo: { std: 540, dst: null },
  Asia_Seoul: { std: 540, dst: null },
  Australia_Sydney: { std: 600, dst: 'AU' },
  Australia_Melbourne: { std: 600, dst: 'AU' },
  Australia_Perth: { std: 480, dst: null },
  Pacific_Auckland: { std: 720, dst: null }
};

const FIXED_OFFSET_RE = /^UTC([+-])(\d{1,2})(?:[.:](\d{2}))?$/i;

function normalizeTimezone(tz) {
  if (!tz || typeof tz !== 'string' || !tz.trim()) {
    return 'UTC';
  }
  const trimmed = tz.trim();
  if (FIXED_OFFSET_RE.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  const underscored = trimmed.replace(/\//g, '_');
  if (IANA_ZONES[underscored]) {
    return underscored;
  }
  // Case-insensitive lookup
  const lower = underscored.toLowerCase();
  const keys = Object.keys(IANA_ZONES);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === lower) {
      return keys[i];
    }
  }
  return null;
}

function isSupportedTimezone(tz) {
  return normalizeTimezone(tz) !== null;
}

function getOffsetMinutes(utcDate, tz) {
  const norm = normalizeTimezone(tz);
  if (!norm) {
    throw new Error('Unsupported timezone: ' + tz);
  }
  if (norm === 'UTC' || norm === 'GMT') {
    return 0;
  }
  const match = FIXED_OFFSET_RE.exec(norm);
  if (match) {
    const sign = match[1] === '-' ? -1 : 1;
    const hours = parseInt(match[2], 10);
    const mins = match[3] ? parseInt(match[3], 10) : 0;
    return sign * (hours * 60 + mins);
  }
  const zone = IANA_ZONES[norm];
  if (!zone.dst) {
    return zone.std;
  }
  const isDst = DST_RULES[zone.dst](utcDate.getTime(), zone.std);
  return isDst ? zone.std + 60 : zone.std;
}

function utcToLocalParts(utcDate, tz) {
  const offsetMin = getOffsetMinutes(utcDate, tz);
  const shifted = new Date(utcDate.getTime() + offsetMin * 60000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    dayOfWeek: shifted.getUTCDay(),
    offsetMinutes: offsetMin
  };
}

function localToUtcDate(parts, tz) {
  const approxUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour || 0,
    parts.minute || 0,
    parts.second || 0
  );
  // Two-pass offset resolution for DST boundaries
  const offset1 = getOffsetMinutes(new Date(approxUtcMs), tz);
  const pass1 = approxUtcMs - offset1 * 60000;
  const offset2 = getOffsetMinutes(new Date(pass1), tz);
  return new Date(approxUtcMs - offset2 * 60000);
}

function formatLocalTimestamp(utcDate, tz) {
  const p = utcToLocalParts(utcDate, tz);
  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  const sign = p.offsetMinutes < 0 ? '-' : '+';
  const absOff = Math.abs(p.offsetMinutes);
  const offH = pad(Math.floor(absOff / 60));
  const offM = pad(absOff % 60);
  return (
    p.year + '-' + pad(p.month) + '-' + pad(p.day) +
    'T' + pad(p.hour) + ':' + pad(p.minute) + ':' + pad(p.second) +
    sign + offH + ':' + offM
  );
}

module.exports = {
  normalizeTimezone,
  isSupportedTimezone,
  getOffsetMinutes,
  utcToLocalParts,
  localToUtcDate,
  formatLocalTimestamp,
  IANA_ZONES
};
