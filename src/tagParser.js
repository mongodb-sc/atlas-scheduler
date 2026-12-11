'use strict';

const { normalizeTimezone, isSupportedTimezone } = require('./timezone');

const DOW_MAP = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6
};

const CONTROL_KEYS = {
  sched_enabled: true,
  sched_tz: true,
  sched_dry_run: true,
  sched_preset: true,
  sched_snooze_until: true,
  sched_min_tier: true,
  sched_max_tier: true,
  sched_analytics_min_tier: true,
  sched_analytics_max_tier: true
};

function parseTime(token) {
  const m = /^(\d{1,2})[.:](\d{2})$/.exec(token);
  if (!m) return null;
  const hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour: hour, minute: minute };
}

function parseDaysOfWeek(expr) {
  const upper = expr.toUpperCase();
  const segments = upper.split('+');
  const set = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i].trim();
    if (!seg) return null;
    if (seg.indexOf('-') !== -1) {
      const bounds = seg.split('-');
      if (bounds.length !== 2) return null;
      const start = DOW_MAP[bounds[0]];
      const end = DOW_MAP[bounds[1]];
      if (start === undefined || end === undefined) return null;
      let cur = start;
      for (let step = 0; step < 7; step++) {
        set[cur] = true;
        if (cur === end) break;
        cur = (cur + 1) % 7;
      }
    } else {
      const d = DOW_MAP[seg];
      if (d === undefined) return null;
      set[d] = true;
    }
  }
  return Object.keys(set).map(function (k) { return parseInt(k, 10); }).sort(function (a, b) { return a - b; });
}

function parseSchedule(whenStr) {
  const trimmed = (whenStr || '').trim();
  const tokens = trimmed.split(/\s+/);
  if (tokens.length < 2) {
    return { error: 'Invalid schedule expression: ' + whenStr };
  }
  const head = tokens[0].toUpperCase();

  if (head === 'DAILY') {
    const time = parseTime(tokens[1]);
    if (!time) return { error: 'Invalid time in DAILY schedule: ' + tokens[1] };
    const sched = { type: 'DAILY', hour: time.hour, minute: time.minute };
    if (tokens.length > 2) {
      sched.warning = 'Unexpected trailing token(s) in DAILY schedule "' + tokens.slice(2).join(' ') + '" ignored; set sched_tz for cluster timezone';
    }
    return sched;
  }

  if (head === 'ONCE') {
    if (tokens.length < 3) return { error: 'ONCE schedule requires YYYY-MM-DD HH.MM: ' + whenStr };
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(tokens[1]);
    if (!dm) return { error: 'Invalid date in ONCE schedule: ' + tokens[1] };
    const time = parseTime(tokens[2]);
    if (!time) return { error: 'Invalid time in ONCE schedule: ' + tokens[2] };
    const sched = {
      type: 'ONCE',
      year: parseInt(dm[1], 10),
      month: parseInt(dm[2], 10),
      day: parseInt(dm[3], 10),
      hour: time.hour,
      minute: time.minute
    };
    if (tokens[3]) {
      if (!isSupportedTimezone(tokens[3])) {
        return { error: 'Unsupported timezone in ONCE schedule: ' + tokens[3] };
      }
      sched.timezone = normalizeTimezone(tokens[3]);
    }
    return sched;
  }

  if (head === 'DOM') {
    if (tokens.length < 3) return { error: 'DOM schedule requires day(s) and time: ' + whenStr };
    const rawDays = tokens[1].split('+');
    const days = [];
    for (let i = 0; i < rawDays.length; i++) {
      const n = parseInt(rawDays[i], 10);
      if (isNaN(n) || n < 1 || n > 31) return { error: 'Invalid day of month: ' + rawDays[i] };
      days.push(n);
    }
    const time = parseTime(tokens[2]);
    if (!time) return { error: 'Invalid time in DOM schedule: ' + tokens[2] };
    const sched = { type: 'DOM', daysOfMonth: days, hour: time.hour, minute: time.minute };
    if (tokens.length > 3) {
      sched.warning = 'Unexpected trailing token(s) in DOM schedule "' + tokens.slice(3).join(' ') + '" ignored; set sched_tz for cluster timezone';
    }
    return sched;
  }

  // Otherwise assume days-of-week expression (e.g., MON-FRI 08.00)
  const dows = parseDaysOfWeek(head);
  if (!dows || dows.length === 0) {
    return { error: 'Unrecognized schedule prefix: ' + tokens[0] };
  }
  const time = parseTime(tokens[1]);
  if (!time) return { error: 'Invalid time in DOW schedule: ' + tokens[1] };
  const sched = { type: 'DOW', daysOfWeek: dows, hour: time.hour, minute: time.minute };
  if (tokens.length > 2) {
    sched.warning = 'Unexpected trailing token(s) in DOW schedule "' + tokens.slice(2).join(' ') + '" ignored; set sched_tz for cluster timezone';
  }
  return sched;
}

function coercePrimitive(valStr) {
  const lower = valStr.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(valStr)) return Number(valStr);
  return valStr;
}

const TIER_NAME_RE = /^[mr]\d+(_nvme)?$/i;
const SEARCH_TIER_NAME_RE = /^s\d+_(highcpu|lowcpu)_nvme$/i;
const TIER_DELTA_RE = /^([+-])(\d+)$/;

function parseTierDelta(token) {
  const m = TIER_DELTA_RE.exec(token || '');
  if (!m) return null;
  const n = parseInt(m[2], 10);
  if (n === 0) return { error: 'Tier step delta must be non-zero: ' + token };
  return { delta: m[1] === '-' ? -n : n };
}

function parseAction(actionStr, presets) {
  const trimmed = (actionStr || '').trim();
  if (!trimmed) return { error: 'Empty action' };
  const lower = trimmed.toLowerCase();

  if (lower === 'pause') return { type: 'pause' };
  if (lower === 'resume') return { type: 'resume' };

  if (lower.indexOf('scale ') === 0) {
    const rest = trimmed.slice(6).trim();
    const parts = rest.split(';').map(function (s) { return s.trim(); }).filter(Boolean);
    const action = { type: 'scale' };

    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const tokens = seg.split(/\s+/);
      const key = tokens[0].toLowerCase();
      if (i === 0 && TIER_NAME_RE.test(tokens[0])) {
        action.instanceSize = tokens[0].toUpperCase();
      } else if (i === 0 && TIER_DELTA_RE.test(tokens[0])) {
        const d = parseTierDelta(tokens[0]);
        if (d.error) return { error: d.error };
        action.tierDelta = d.delta;
      } else if (key === 'up' || key === 'down') {
        const rawSteps = tokens[1] !== undefined ? tokens[1] : '1';
        if (!/^\d+$/.test(rawSteps)) return { error: 'Invalid tier step count: ' + seg };
        const steps = parseInt(rawSteps, 10);
        if (steps <= 0) return { error: 'Tier step count must be positive: ' + seg };
        action.tierDelta = key === 'up' ? steps : -steps;
      } else if (key === 'tier' || key === 'size') {
        const val = tokens[1] || '';
        if (TIER_DELTA_RE.test(val)) {
          const d = parseTierDelta(val);
          if (d.error) return { error: d.error };
          action.tierDelta = d.delta;
        } else if (TIER_NAME_RE.test(val)) {
          action.instanceSize = val.toUpperCase();
        } else {
          return { error: 'Invalid tier value: ' + seg };
        }
      } else if (key === 'analytics_tier' || key === 'analytics_size') {
        const val = tokens[1] || '';
        if (val.toLowerCase() === 'up' || val.toLowerCase() === 'down') {
          const rawSteps = tokens[2] !== undefined ? tokens[2] : '1';
          if (!/^\d+$/.test(rawSteps)) return { error: 'Invalid analytics tier step count: ' + seg };
          const steps = parseInt(rawSteps, 10);
          if (steps <= 0) return { error: 'Analytics tier step count must be positive: ' + seg };
          action.analyticsTierDelta = val.toLowerCase() === 'up' ? steps : -steps;
        } else if (TIER_DELTA_RE.test(val)) {
          const d = parseTierDelta(val);
          if (d.error) return { error: d.error };
          action.analyticsTierDelta = d.delta;
        } else if (TIER_NAME_RE.test(val)) {
          action.analyticsInstanceSize = val.toUpperCase();
        } else {
          return { error: 'Invalid analytics tier value: ' + seg };
        }
      } else if (key === 'disk') {
        const gb = Number(tokens[1]);
        if (isNaN(gb) || gb <= 0) return { error: 'Invalid disk size: ' + seg };
        action.diskSizeGB = gb;
      } else if (key === 'iops') {
        const iops = Number(tokens[1]);
        if (isNaN(iops) || iops <= 0) return { error: 'Invalid iops: ' + seg };
        action.diskIOPS = iops;
      } else if (key === 'nodes') {
        const n = parseInt(tokens[1], 10);
        if (isNaN(n) || n < 3) return { error: 'Invalid electable nodes: ' + seg };
        action.electableNodes = n;
      } else if (key === 'ro') {
        const n = parseInt(tokens[1], 10);
        if (isNaN(n) || n < 0) return { error: 'Invalid read-only nodes: ' + seg };
        action.readOnlyNodes = n;
      } else if (key === 'analytics') {
        const val = tokens[1] || '';
        if (val.toLowerCase() === 'up' || val.toLowerCase() === 'down') {
          const rawSteps = tokens[2] !== undefined ? tokens[2] : '1';
          if (!/^\d+$/.test(rawSteps)) return { error: 'Invalid analytics tier step count: ' + seg };
          const steps = parseInt(rawSteps, 10);
          if (steps <= 0) return { error: 'Analytics tier step count must be positive: ' + seg };
          action.analyticsTierDelta = val.toLowerCase() === 'up' ? steps : -steps;
        } else if (TIER_DELTA_RE.test(val)) {
          const d = parseTierDelta(val);
          if (d.error) return { error: d.error };
          action.analyticsTierDelta = d.delta;
        } else if (TIER_NAME_RE.test(val)) {
          action.analyticsInstanceSize = val.toUpperCase();
        } else {
          const n = parseInt(val, 10);
          if (isNaN(n) || n < 0) return { error: 'Invalid analytics parameter: ' + seg };
          action.analyticsNodes = n;
        }
      } else if (key === 'search' || key === 'search_tier') {
        const val = tokens[1] || '';
        if (val.toLowerCase() === 'up' || val.toLowerCase() === 'down') {
          const rawSteps = tokens[2] !== undefined ? tokens[2] : '1';
          if (!/^\d+$/.test(rawSteps)) return { error: 'Invalid search tier step count: ' + seg };
          const steps = parseInt(rawSteps, 10);
          if (steps <= 0) return { error: 'Search tier step count must be positive: ' + seg };
          action.searchTierDelta = val.toLowerCase() === 'up' ? steps : -steps;
        } else if (TIER_DELTA_RE.test(val)) {
          const d = parseTierDelta(val);
          if (d.error) return { error: d.error };
          action.searchTierDelta = d.delta;
        } else if (SEARCH_TIER_NAME_RE.test(val)) {
          action.searchInstanceSize = val.toUpperCase();
        } else {
          return { error: 'Invalid search tier value: ' + seg };
        }
      } else if (key === 'search_nodes') {
        const n = parseInt(tokens[1], 10);
        if (isNaN(n) || n < 2) return { error: 'Invalid search nodes (minimum 2): ' + seg };
        action.searchNodes = n;
      } else if (key === 'region') {
        action.regionName = (tokens[1] || '').toUpperCase();
      } else if (key === 'autoscale') {
        const val = (tokens[1] || '').toLowerCase();
        if (val === 'off' || val === 'false') {
          action.autoScaling = { enabled: false };
        } else if (val.indexOf('-') !== -1) {
          const bounds = val.toUpperCase().split('-');
          action.autoScaling = {
            enabled: true,
            minInstanceSize: bounds[0],
            maxInstanceSize: bounds[1]
          };
        } else {
          return { error: 'Invalid autoscale syntax: ' + seg };
        }
      } else {
        return { error: 'Unknown scale parameter: ' + seg };
      }
    }
    return action;
  }

  if (lower.indexOf('patch ') === 0) {
    const rest = trimmed.slice(6).trim();
    const parts = rest.split(';').map(function (s) { return s.trim(); }).filter(Boolean);
    const fields = {};
    for (let i = 0; i < parts.length; i++) {
      const idx = parts[i].indexOf(' ');
      if (idx === -1) return { error: 'Invalid patch field (expected "path value"): ' + parts[i] };
      const fieldPath = parts[i].slice(0, idx).trim();
      const fieldVal = parts[i].slice(idx + 1).trim();
      fields[fieldPath] = coercePrimitive(fieldVal);
    }
    if (Object.keys(fields).length === 0) return { error: 'Empty patch fields' };
    return { type: 'patch', fields: fields };
  }

  if (lower.indexOf('preset ') === 0) {
    const presetName = trimmed.slice(7).trim();
    const preset = presets && presets[presetName];
    if (!preset || preset.type !== 'patch' || !preset.payload) {
      return { error: 'Unknown or invalid patch preset: ' + presetName };
    }
    return { type: 'preset', presetName: presetName, payload: preset.payload };
  }

  return { error: 'Unrecognized action: ' + actionStr };
}

function parseClusterTags(tags, presets) {
  const tagList = Array.isArray(tags) ? tags : [];
  const presetMap = presets || {};
  const result = {
    enabled: true,
    timezone: 'UTC',
    dryRun: null,
    snoozeUntil: null,
    bounds: {},
    rules: [],
    warnings: [],
    rawTags: {}
  };

  let hasAnySchedTag = false;
  let presetNames = [];

  for (let i = 0; i < tagList.length; i++) {
    const t = tagList[i];
    if (!t || !t.key) continue;
    const key = String(t.key).trim();
    const val = String(t.value || '').trim();
    result.rawTags[key] = val;

    if (key === 'sched_enabled') {
      hasAnySchedTag = true;
      result.enabled = val.toLowerCase() !== 'false';
    } else if (key === 'sched_tz') {
      hasAnySchedTag = true;
      if (isSupportedTimezone(val)) {
        result.timezone = normalizeTimezone(val);
      } else {
        result.warnings.push('Unsupported sched_tz "' + val + '"; defaulting to UTC');
      }
    } else if (key === 'sched_dry_run') {
      hasAnySchedTag = true;
      result.dryRun = val.toLowerCase() === 'true';
    } else if (key === 'sched_preset') {
      hasAnySchedTag = true;
      presetNames = val.split(';').map(function (s) { return s.trim(); }).filter(Boolean);
    } else if (key === 'sched_snooze_until') {
      hasAnySchedTag = true;
      const parsedSnooze = parseSchedule('ONCE ' + val);
      if (parsedSnooze.error) {
        result.warnings.push('Invalid sched_snooze_until "' + val + '": ' + parsedSnooze.error);
      } else {
        result.snoozeUntil = parsedSnooze;
      }
    } else if (key === 'sched_min_tier') {
      hasAnySchedTag = true;
      if (TIER_NAME_RE.test(val)) result.bounds.minTier = val.toUpperCase();
      else result.warnings.push('Invalid sched_min_tier "' + val + '"');
    } else if (key === 'sched_max_tier') {
      hasAnySchedTag = true;
      if (TIER_NAME_RE.test(val)) result.bounds.maxTier = val.toUpperCase();
      else result.warnings.push('Invalid sched_max_tier "' + val + '"');
    } else if (key === 'sched_analytics_min_tier') {
      hasAnySchedTag = true;
      if (TIER_NAME_RE.test(val)) result.bounds.analyticsMinTier = val.toUpperCase();
      else result.warnings.push('Invalid sched_analytics_min_tier "' + val + '"');
    } else if (key === 'sched_analytics_max_tier') {
      hasAnySchedTag = true;
      if (TIER_NAME_RE.test(val)) result.bounds.analyticsMaxTier = val.toUpperCase();
      else result.warnings.push('Invalid sched_analytics_max_tier "' + val + '"');
    }
  }

  // Expand profile presets first
  for (let p = 0; p < presetNames.length; p++) {
    const pName = presetNames[p];
    const prof = presetMap[pName];
    if (!prof || prof.type !== 'profile' || !Array.isArray(prof.rules)) {
      result.warnings.push('Unknown or invalid schedule profile preset: ' + pName);
      continue;
    }
    for (let r = 0; r < prof.rules.length; r++) {
      const pr = prof.rules[r];
      const sched = parseSchedule(pr.when);
      if (sched.error) {
        result.warnings.push('Preset "' + pName + '" rule "' + pr.name + '": ' + sched.error);
        continue;
      }
      const act = pr.payload
        ? { type: 'preset', presetName: pName + ':' + pr.name, payload: pr.payload }
        : parseAction(pr.action, presetMap);
      if (act.error) {
        result.warnings.push('Preset "' + pName + '" rule "' + pr.name + '": ' + act.error);
        continue;
      }
      result.rules.push({
        name: pr.name || (pName + '_' + r),
        source: 'preset:' + pName,
        isPreset: true,
        schedule: sched,
        action: act
      });
    }
  }

  // Parse inline sched_* rule tags
  for (let i = 0; i < tagList.length; i++) {
    const t = tagList[i];
    if (!t || !t.key) continue;
    const key = String(t.key).trim();
    if (key.indexOf('sched_') !== 0 || CONTROL_KEYS[key]) continue;

    hasAnySchedTag = true;
    const ruleName = key.slice(6);
    const val = String(t.value || '').trim();
    const atIdx = val.indexOf('@');
    if (atIdx === -1) {
      result.warnings.push('Tag "' + key + '" missing "@" separator: ' + val);
      continue;
    }
    const actionPart = val.slice(0, atIdx).trim();
    const whenPart = val.slice(atIdx + 1).trim();

    const sched = parseSchedule(whenPart);
    if (sched.error) {
      result.warnings.push('Tag "' + key + '": ' + sched.error);
      continue;
    }
    if (sched.warning) {
      result.warnings.push('Tag "' + key + '": ' + sched.warning);
    }
    const act = parseAction(actionPart, presetMap);
    if (act.error) {
      result.warnings.push('Tag "' + key + '": ' + act.error);
      continue;
    }
    result.rules.push({
      name: ruleName,
      tagKey: key,
      source: 'tag:' + key,
      isPreset: false,
      schedule: sched,
      action: act
    });
  }

  result.hasSchedulerTags = hasAnySchedTag;
  return result;
}

module.exports = {
  parseClusterTags,
  parseSchedule,
  parseAction
};
