'use strict';

function buildHighlights(executions) {
  const list = Array.isArray(executions) ? executions : [];
  const highlights = [];
  for (let i = 0; i < list.length; i++) {
    const ex = list[i];
    const hasFallback = Array.isArray(ex.fallbackAttempts) && ex.fallbackAttempts.length > 0;
    const isPolicyBlock = ex.status === 'skipped' && ex.errorMessage && ex.errorMessage.indexOf('Blocked by security policy') === 0;
    const isInteresting = ex.status === 'applied' || ex.status === 'error' || ex.status === 'dry_run' || isPolicyBlock || hasFallback;
    if (!isInteresting) continue;
    highlights.push({
      projectName: ex.projectName,
      clusterName: ex.clusterName,
      ruleName: ex.ruleName,
      status: ex.status,
      actionSummary: ex.actionSummary || null,
      fallbackCount: hasFallback ? ex.fallbackAttempts.length : 0,
      errorMessage: ex.errorMessage || null
    });
  }
  return highlights;
}

function formatHighlightLine(h) {
  let line = '• [' + h.status.toUpperCase() + '] ' + h.projectName + '/' + h.clusterName + ' (' + h.ruleName + ')';
  if (h.actionSummary) line += ': ' + h.actionSummary;
  if (h.fallbackCount > 0) line += ' [fallback after ' + h.fallbackCount + ' attempt(s)]';
  if (h.errorMessage) line += ' — ' + h.errorMessage;
  return line;
}

function detectWebhookChannel(webhookUrl, configuredChannel) {
  const explicit = String(configuredChannel || 'auto').toLowerCase().trim();
  if (explicit && explicit !== 'auto') return explicit;
  const u = String(webhookUrl || '').toLowerCase();
  if (u.indexOf('hooks.slack.com') !== -1) return 'slack';
  if (u.indexOf('chat.googleapis.com') !== -1) return 'google_chat';
  if (u.indexOf('webhook.office.com') !== -1 || u.indexOf('logic.azure.com') !== -1 || u.indexOf('powerplatform.com') !== -1) return 'teams';
  if (u.indexOf('discord.com/api/webhooks') !== -1 || u.indexOf('discordapp.com/api/webhooks') !== -1) return 'discord';
  return 'generic';
}

function buildChannelPayload(channel, parts) {
  if (channel === 'slack') {
    return {
      text: parts.fullText,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: parts.title } },
        { type: 'section', text: { type: 'mrkdwn', text: parts.summaryText } }
      ].concat(
        parts.detailLines.length > 0
          ? [{ type: 'section', text: { type: 'mrkdwn', text: parts.detailLines.join('\n') } }]
          : []
      )
    };
  }
  if (channel === 'google_chat') {
    return { text: parts.fullText };
  }
  if (channel === 'teams') {
    return { title: parts.title, text: parts.fullText };
  }
  if (channel === 'discord') {
    const content = parts.fullText.length > 1990 ? parts.fullText.slice(0, 1987) + '...' : parts.fullText;
    return { content: content };
  }
  return parts.genericPayload;
}

async function sendWebhookNotification(opts) {
  const webhookUrl = opts.webhookUrl;
  const mode = opts.webhookMode || 'actions_and_errors';
  const summary = opts.summary;
  const http = opts.http;
  const highlights = buildHighlights(opts.executions);

  if (!webhookUrl || mode === 'off' || !http) return { sent: false };
  if (webhookUrl.indexOf('https://') !== 0) {
    return { sent: false, reason: 'WEBHOOK_URL must use https://' };
  }

  const hasActions = (summary.actionsApplied || 0) > 0 || (summary.dryRunCount || 0) > 0;
  const hasErrors = (summary.errorCount || 0) > 0;
  const hasPolicyBlocksOrFallbacks = highlights.some(function (h) {
    return h.fallbackCount > 0 || (h.errorMessage && h.errorMessage.indexOf('Blocked by security policy') === 0);
  });

  if (mode === 'errors_only' && !hasErrors && !hasPolicyBlocksOrFallbacks) return { sent: false };
  if (mode === 'actions_and_errors' && !hasActions && !hasErrors && !hasPolicyBlocksOrFallbacks) return { sent: false };

  const channel = detectWebhookChannel(webhookUrl, opts.webhookChannel);
  const title = 'Atlas Scheduler Run' + (summary.dryRun ? ' (DRY RUN)' : '');
  const summaryText =
    title + ' | Bucket: ' + summary.bucketKey +
    ' | Scanned: ' + summary.clustersScanned +
    ' | Applied: ' + summary.actionsApplied +
    ' | DryRun: ' + summary.dryRunCount +
    ' | Skipped: ' + summary.skippedCount +
    ' | Errors: ' + summary.errorCount;

  const detailLines = highlights.slice(0, 15).map(formatHighlightLine);
  const fullText = detailLines.length > 0 ? summaryText + '\n' + detailLines.join('\n') : summaryText;

  const body = buildChannelPayload(channel, {
    title: title,
    summaryText: summaryText,
    detailLines: detailLines,
    fullText: fullText,
    genericPayload: { event: 'atlas_scheduler_run', summary: summary, highlights: highlights }
  });

  await http.post({
    url: webhookUrl,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(body)
  });
  return { sent: true, channel: channel, highlightCount: highlights.length };
}

async function sendDailyDigestNotification(opts) {
  const webhookUrl = opts.webhookUrl;
  const http = opts.http;
  if (!webhookUrl || !http) return { sent: false };
  if (webhookUrl.indexOf('https://') !== 0) {
    return { sent: false, reason: 'WEBHOOK_URL must use https://' };
  }

  const channel = detectWebhookChannel(webhookUrl, opts.webhookChannel);
  const tz = opts.timezone || 'UTC';
  const dateKey = opts.dateKey || '';
  const events = Array.isArray(opts.events) ? opts.events : [];
  const title = 'Atlas Scheduler Daily Digest (' + dateKey + ', next 24h)';
  const summaryText =
    title + ' | Timezone: ' + tz + ' | Scheduled events: ' + events.length;

  const detailLines = events.length > 0
    ? events.slice(0, 25).map(function (ev) {
        return '• ' + ev.scheduledLocal + ' — ' + ev.projectName + '/' + ev.clusterName +
          ' (' + ev.ruleName + '): ' + ev.actionSummary;
      })
    : ['No scheduled cluster events in the next 24 hours.'];

  if (events.length > 25) {
    detailLines.push('...and ' + (events.length - 25) + ' more event(s).');
  }

  const fullText = summaryText + '\n' + detailLines.join('\n');
  const body = buildChannelPayload(channel, {
    title: title,
    summaryText: summaryText,
    detailLines: detailLines,
    fullText: fullText,
    genericPayload: {
      event: 'atlas_scheduler_daily_digest',
      dateKey: dateKey,
      timezone: tz,
      eventCount: events.length,
      events: events
    }
  });

  await http.post({
    url: webhookUrl,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(body)
  });
  return { sent: true, channel: channel, eventCount: events.length };
}

module.exports = {
  sendWebhookNotification,
  sendDailyDigestNotification,
  detectWebhookChannel,
  buildHighlights
};
