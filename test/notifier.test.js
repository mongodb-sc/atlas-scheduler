'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { sendWebhookNotification, buildHighlights } = require('../src/notifier');

describe('notifier', () => {
  it('skips sending when disabled, missing url/http, or non-https', async () => {
    const http = { post: async () => { throw new Error('should not be called'); } };
    assert.deepEqual(await sendWebhookNotification({ webhookUrl: '', summary: {}, http }), { sent: false });
    assert.deepEqual(await sendWebhookNotification({ webhookUrl: 'https://example.com', webhookMode: 'off', summary: {}, http }), { sent: false });
    const nonHttps = await sendWebhookNotification({ webhookUrl: 'http://insecure.example.com', summary: { errorCount: 1 }, http });
    assert.equal(nonHttps.sent, false);
    assert.match(nonHttps.reason, /https/);
  });

  it('sends Slack payload as plain JSON string with per-execution highlights for errors, fallbacks, and policy blocks', async () => {
    const calls = [];
    const http = { post: async (req) => { calls.push(req); return { statusCode: 200 }; } };
    const executions = [
      {
        projectName: 'Prod',
        clusterName: 'app-1',
        ruleName: 'peak_up',
        status: 'applied',
        actionSummary: 'Scale cluster to M80',
        fallbackAttempts: [{ summary: 'Scale cluster to M60', reason: 'capacity', error: 'OUT_OF_CAPACITY' }]
      },
      {
        projectName: 'Prod',
        clusterName: 'app-2',
        ruleName: 'bad_pause',
        status: 'skipped',
        errorMessage: 'Blocked by security policy: Pause blocked on protected cluster'
      }
    ];
    const res = await sendWebhookNotification({
      webhookUrl: 'https://hooks.slack.com/services/T00/B00/XXX',
      webhookMode: 'errors_only',
      summary: { bucketKey: '2026-12-11T08:00', clustersScanned: 2, actionsApplied: 1, dryRunCount: 0, skippedCount: 1, errorCount: 0 },
      executions,
      http
    });
    assert.equal(res.sent, true);
    assert.equal(res.highlightCount, 2);
    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0].body, 'string');
    assert.equal(calls[0].encodeBodyAsJSON, undefined);
    const parsed = JSON.parse(calls[0].body);
    assert.ok(parsed.blocks.length === 3);
    assert.match(parsed.text, /fallback after 1 attempt/);
    assert.match(parsed.text, /Blocked by security policy/);
  });

  it('sends generic JSON payload and respects webhookMode gating', async () => {
    const calls = [];
    const http = { post: async (req) => { calls.push(req); return { statusCode: 200 }; } };
    const quiet = await sendWebhookNotification({
      webhookUrl: 'https://events.example.com/hook',
      webhookMode: 'actions_and_errors',
      summary: { bucketKey: '2026-12-11T08:00', clustersScanned: 1, actionsApplied: 0, dryRunCount: 0, skippedCount: 0, errorCount: 0 },
      executions: [],
      http
    });
    assert.equal(quiet.sent, false);

    const loud = await sendWebhookNotification({
      webhookUrl: 'https://events.example.com/hook',
      webhookMode: 'all',
      summary: { bucketKey: '2026-12-11T08:00', clustersScanned: 1, actionsApplied: 0, dryRunCount: 0, skippedCount: 0, errorCount: 0 },
      executions: [],
      http
    });
    assert.equal(loud.sent, true);
    const parsed = JSON.parse(calls[0].body);
    assert.equal(parsed.event, 'atlas_scheduler_run');
    assert.deepEqual(parsed.highlights, []);
    assert.deepEqual(buildHighlights(null), []);
  });
});
