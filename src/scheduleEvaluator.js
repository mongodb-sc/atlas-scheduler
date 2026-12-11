'use strict';

const { utcToLocalParts, localToUtcDate } = require('./timezone');

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function getEvaluationWindow(nowDate, windowMinutes) {
  const wm = windowMinutes || 15;
  const ms = wm * 60000;
  const startMs = Math.floor(nowDate.getTime() / ms) * ms;
  const windowStart = new Date(startMs);
  const windowEnd = new Date(startMs + ms);
  const bucketKey =
    windowStart.getUTCFullYear() + '-' +
    pad2(windowStart.getUTCMonth() + 1) + '-' +
    pad2(windowStart.getUTCDate()) + 'T' +
    pad2(windowStart.getUTCHours()) + ':' +
    pad2(windowStart.getUTCMinutes());

  return {
    windowStart: windowStart,
    windowEnd: windowEnd,
    windowMinutes: wm,
    bucketKey: bucketKey
  };
}

function getCatchUpWindow(win, catchUpWindowMinutes) {
  const cm = Math.max(0, Number(catchUpWindowMinutes) || 0);
  if (cm === 0) return win;
  const wm = win.windowMinutes || 15;
  const stepMs = wm * 60000;
  const alignedLookbackMs = Math.ceil((cm * 60000) / stepMs) * stepMs;
  const scanStart = new Date(win.windowStart.getTime() - alignedLookbackMs);
  return {
    windowStart: scanStart,
    windowEnd: win.windowEnd,
    windowMinutes: wm,
    bucketKey: win.bucketKey
  };
}

function getCatchUpBucketKeys(win, catchUpWindowMinutes) {
  const scan = getCatchUpWindow(win, catchUpWindowMinutes);
  const wm = scan.windowMinutes || 15;
  const stepMs = wm * 60000;
  const keys = [];
  for (let ms = scan.windowStart.getTime(); ms < scan.windowEnd.getTime(); ms += stepMs) {
    keys.push(getEvaluationWindow(new Date(ms), wm).bucketKey);
  }
  return keys;
}

function ruleMatchesWindow(rule, windowObj, defaultTz) {
  const sched = rule.schedule;
  const tz = sched.timezone || defaultTz || 'UTC';
  const startMs = windowObj.windowStart.getTime();
  const endMs = windowObj.windowEnd.getTime();

  if (sched.type === 'ONCE') {
    const targetUtc = localToUtcDate(
      {
        year: sched.year,
        month: sched.month,
        day: sched.day,
        hour: sched.hour,
        minute: sched.minute
      },
      tz
    );
    const tMs = targetUtc.getTime();
    return tMs >= startMs && tMs < endMs ? targetUtc : null;
  }

  // Check candidate date(s) spanning [windowStart, windowEnd) (supports multi-hour/day catch-up windows)
  const candidateDays = [];
  const seenDays = {};
  const dayStepMs = 12 * 3600000;
  for (let ms = startMs; ms < endMs; ms += dayStepMs) {
    const lp = utcToLocalParts(new Date(ms), tz);
    const dk = lp.year + '-' + lp.month + '-' + lp.day;
    if (!seenDays[dk]) {
      seenDays[dk] = true;
      candidateDays.push({ year: lp.year, month: lp.month, day: lp.day, dayOfWeek: lp.dayOfWeek });
    }
  }
  const localEnd = utcToLocalParts(new Date(endMs - 1000), tz);
  const endDk = localEnd.year + '-' + localEnd.month + '-' + localEnd.day;
  if (!seenDays[endDk]) {
    candidateDays.push({
      year: localEnd.year,
      month: localEnd.month,
      day: localEnd.day,
      dayOfWeek: localEnd.dayOfWeek
    });
  }

  // Return the most recent fire time inside [startMs, endMs)
  let latestMatch = null;
  for (let i = 0; i < candidateDays.length; i++) {
    const cd = candidateDays[i];
    if (sched.type === 'DOW' && sched.daysOfWeek.indexOf(cd.dayOfWeek) === -1) {
      continue;
    }
    if (sched.type === 'DOM' && sched.daysOfMonth.indexOf(cd.day) === -1) {
      continue;
    }
    const targetUtc = localToUtcDate(
      {
        year: cd.year,
        month: cd.month,
        day: cd.day,
        hour: sched.hour,
        minute: sched.minute
      },
      tz
    );
    const tMs = targetUtc.getTime();
    if (tMs >= startMs && tMs < endMs) {
      if (!latestMatch || tMs > latestMatch.getTime()) {
        latestMatch = targetUtc;
      }
    }
  }
  return latestMatch;
}

function evaluateRulesForWindow(rules, windowObj, defaultTz) {
  const matched = [];
  const wm = (windowObj && windowObj.windowMinutes) || 15;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const fireUtc = ruleMatchesWindow(r, windowObj, defaultTz);
    if (fireUtc) {
      const scheduledBucketKey = getEvaluationWindow(fireUtc, wm).bucketKey;
      matched.push(Object.assign({}, r, {
        scheduledAtUtc: fireUtc,
        scheduledBucketKey: scheduledBucketKey
      }));
    }
  }
  return matched;
}

function getActionCategory(action) {
  if (action.type === 'pause' || action.type === 'resume') return 'lifecycle';
  if (action.type === 'scale') return 'scale';
  return 'patch';
}

function rulePriority(rule) {
  let score = 0;
  if (rule.schedule && rule.schedule.type === 'ONCE') score += 100;
  if (!rule.isPreset) score += 10;
  return score;
}

function shouldReplaceRule(candidate, existing) {
  const candMs = candidate.scheduledAtUtc ? candidate.scheduledAtUtc.getTime() : 0;
  const existMs = existing.scheduledAtUtc ? existing.scheduledAtUtc.getTime() : 0;
  // Across different buckets, the newer scheduled rule represents the fresher desired state.
  if (candidate.scheduledBucketKey && existing.scheduledBucketKey &&
      candidate.scheduledBucketKey !== existing.scheduledBucketKey) {
    return candMs > existMs;
  }
  return rulePriority(candidate) >= rulePriority(existing);
}

function resolveConflicts(matchedRules) {
  if (!matchedRules || matchedRules.length <= 1) return matchedRules || [];
  const byCategory = {};
  for (let i = 0; i < matchedRules.length; i++) {
    const r = matchedRules[i];
    const cat = getActionCategory(r.action);
    if (!byCategory[cat]) {
      byCategory[cat] = r;
    } else if (shouldReplaceRule(r, byCategory[cat])) {
      byCategory[cat] = r;
    }
  }
  // Never combine pause/resume with scale/patch in the same tick; lifecycle wins if pause,
  // or if resume, run resume first (scale/patch deferred to next tick once IDLE).
  if (byCategory.lifecycle) {
    return [byCategory.lifecycle];
  }
  const out = [];
  if (byCategory.scale) out.push(byCategory.scale);
  if (byCategory.patch) out.push(byCategory.patch);
  return out;
}

function generateUpcomingEvents(rules, fromDate, days, defaultTz) {
  const numDays = Math.min(Math.max(days || 7, 1), 90);
  const startMs = fromDate.getTime();
  const endMs = startMs + numDays * 86400000;
  const events = [];

  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const sched = r.schedule;
    const tz = sched.timezone || defaultTz || 'UTC';

    if (sched.type === 'ONCE') {
      const ts = localToUtcDate(
        {
          year: sched.year,
          month: sched.month,
          day: sched.day,
          hour: sched.hour,
          minute: sched.minute
        },
        tz
      );
      if (ts.getTime() >= startMs && ts.getTime() < endMs) {
        events.push({
          rule: r,
          timestampUtc: ts,
          timezone: tz,
          scheduleType: 'one-time'
        });
      }
      continue;
    }

    // Iterate day by day across [fromDate - 1 day, fromDate + numDays + 1 day] to cover timezone offsets
    for (let d = -1; d <= numDays + 1; d++) {
      const probe = new Date(startMs + d * 86400000);
      const lp = utcToLocalParts(probe, tz);
      if (sched.type === 'DOW' && sched.daysOfWeek.indexOf(lp.dayOfWeek) === -1) {
        continue;
      }
      if (sched.type === 'DOM' && sched.daysOfMonth.indexOf(lp.day) === -1) {
        continue;
      }
      const ts = localToUtcDate(
        {
          year: lp.year,
          month: lp.month,
          day: lp.day,
          hour: sched.hour,
          minute: sched.minute
        },
        tz
      );
      const tMs = ts.getTime();
      if (tMs >= startMs && tMs < endMs) {
        events.push({
          rule: r,
          timestampUtc: ts,
          timezone: tz,
          scheduleType: 'recurring'
        });
      }
    }
  }

  // Deduplicate identical (rule.name, timestampUtc)
  const seen = {};
  const deduped = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const k = ev.rule.name + '@' + ev.timestampUtc.getTime();
    if (!seen[k]) {
      seen[k] = true;
      deduped.push(ev);
    }
  }

  deduped.sort(function (a, b) {
    return a.timestampUtc.getTime() - b.timestampUtc.getTime();
  });
  return deduped;
}

module.exports = {
  getEvaluationWindow,
  getCatchUpWindow,
  getCatchUpBucketKeys,
  evaluateRulesForWindow,
  resolveConflicts,
  generateUpcomingEvents
};
