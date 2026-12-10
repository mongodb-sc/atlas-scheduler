'use strict';

async function sendWebhookNotification(opts) {
  const webhookUrl = opts.webhookUrl;
  const mode = opts.webhookMode || 'actions_and_errors';
  const summary = opts.summary;
  const http = opts.http;

  if (!webhookUrl || mode === 'off' || !http) return { sent: false };
  if (webhookUrl.indexOf('https://') !== 0) {
    return { sent: false, reason: 'WEBHOOK_URL must use https://' };
  }

  const hasActions = (summary.actionsApplied || 0) > 0 || (summary.dryRunCount || 0) > 0;
  const hasErrors = (summary.errorCount || 0) > 0;

  if (mode === 'errors_only' && !hasErrors) return { sent: false };
  if (mode === 'actions_and_errors' && !hasActions && !hasErrors) return { sent: false };

  const isSlack = webhookUrl.indexOf('hooks.slack.com') !== -1;
  const title = 'Atlas Tag Scheduler Run' + (summary.dryRun ? ' (DRY RUN)' : '');
  const text =
    title + ' | Bucket: ' + summary.bucketKey +
    ' | Scanned: ' + summary.clustersScanned +
    ' | Applied: ' + summary.actionsApplied +
    ' | DryRun: ' + summary.dryRunCount +
    ' | Skipped: ' + summary.skippedCount +
    ' | Errors: ' + summary.errorCount;

  const body = isSlack
    ? {
        text: text,
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: title } },
          { type: 'section', text: { type: 'mrkdwn', text: text } }
        ]
      }
    : { event: 'atlas_tag_scheduler_run', summary: summary };

  await http.post({
    url: webhookUrl,
    headers: { 'Content-Type': ['application/json'] },
    body: body,
    encodeBodyAsJSON: true
  });
  return { sent: true };
}

module.exports = {
  sendWebhookNotification
};
