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

  const isSlack = webhookUrl.indexOf('hooks.slack.com') !== -1;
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

  const body = isSlack
    ? {
        text: fullText,
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: title } },
          { type: 'section', text: { type: 'mrkdwn', text: summaryText } }
        ].concat(
          detailLines.length > 0
            ? [{ type: 'section', text: { type: 'mrkdwn', text: detailLines.join('\n') } }]
            : []
        )
      }
    : { event: 'atlas_scheduler_run', summary: summary, highlights: highlights };

  await http.post({
    url: webhookUrl,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(body)
  });
  return { sent: true, highlightCount: highlights.length };
}

module.exports = {
  sendWebhookNotification,
  buildHighlights
};
