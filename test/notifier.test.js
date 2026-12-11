'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  sendWebhookNotification,
  sendDailyDigestNotification,
  buildClientSecretExpiryReminder,
  dispatchNotification,
  detectWebhookChannel,
  buildHighlights
} = require('../src/notifier');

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

  it('auto-detects and formats Google Chat, Microsoft Teams, and Discord webhooks', async () => {
    assert.equal(detectWebhookChannel('https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t'), 'google_chat');
    assert.equal(detectWebhookChannel('https://org.webhook.office.com/webhookb2/abc'), 'teams');
    assert.equal(detectWebhookChannel('https://discord.com/api/webhooks/123/tok'), 'discord');
    assert.equal(detectWebhookChannel('https://example.com/hook', 'google_chat'), 'google_chat');

    const calls = [];
    const http = { post: async (req) => { calls.push(JSON.parse(req.body)); return { statusCode: 200 }; } };
    const summary = { bucketKey: '2026-12-11T09:00', clustersScanned: 1, actionsApplied: 1, dryRunCount: 0, skippedCount: 0, errorCount: 0 };

    await sendWebhookNotification({ webhookUrl: 'https://chat.googleapis.com/v1/spaces/AAA/messages', summary, executions: [], http });
    await sendWebhookNotification({ webhookUrl: 'https://org.webhook.office.com/webhookb2/abc', summary, executions: [], http });
    await sendWebhookNotification({ webhookUrl: 'https://discord.com/api/webhooks/123/tok', summary, executions: [], http });

    assert.equal(typeof calls[0].text, 'string');
    assert.equal(calls[0].blocks, undefined);
    assert.equal(typeof calls[1].title, 'string');
    assert.equal(typeof calls[1].text, 'string');
    assert.equal(typeof calls[2].content, 'string');
  });

  it('sends a daily 24-hour digest formatted for Google Chat and generic webhooks', async () => {
    const calls = [];
    const http = { post: async (req) => { calls.push(JSON.parse(req.body)); return { statusCode: 200 }; } };
    const res = await sendDailyDigestNotification({
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/AAA/messages',
      timezone: 'Asia_Kolkata',
      dateKey: '2026-12-11',
      events: [
        {
          scheduledLocal: '2026-12-11 20:00 Asia_Kolkata',
          projectName: 'Prod',
          clusterName: 'app-1',
          ruleName: 'night_off',
          actionSummary: 'Pause cluster'
        }
      ],
      http
    });
    assert.equal(res.sent, true);
    assert.equal(res.channel, 'google_chat');
    assert.equal(res.eventCount, 1);
    assert.match(calls[0].text, /Daily Digest \(2026-12-11, next 24h\)/);
    assert.match(calls[0].text, /app-1 \(night_off\): Pause cluster/);
  });

  it('builds a client-secret reminder only inside the reminder window', () => {
    const soon = buildClientSecretExpiryReminder({
      expiresAt: '2026-12-18T11:51:07Z',
      now: '2026-12-11T13:40:00Z',
      reminderDays: 30,
      expiresLocal: '2026-12-18T17:21:07+05:30'
    });
    assert.equal(soon.daysRemaining, 7);
    assert.match(soon.text, /expires in 7 days \(2026-12-18T17:21:07\+05:30\)/);
    assert.match(soon.text, /npm run install:atlas/);
    assert.equal(buildClientSecretExpiryReminder({
      expiresAt: '2027-12-11T11:51:07Z',
      now: '2026-12-11T13:40:00Z',
      reminderDays: 30
    }), null);
  });

  it('routes each notification type to its sender instead of the run-summary sender', async () => {
    const posts = [];
    const http = { post: async (req) => { posts.push(JSON.parse(req.body)); return { statusCode: 200 }; } };
    const reminder = await dispatchNotification('client_secret_expiry', {
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/x/messages',
      webhookMode: 'actions_and_errors',
      webhookChannel: 'google_chat',
      expiresAt: '2026-12-18T11:51:07Z',
      expiresLocal: '2026-12-18T17:21:07+05:30',
      now: '2026-12-11T13:40:00Z',
      reminderDays: 30,
      http
    });
    assert.equal(reminder.sent, true);
    assert.equal(reminder.daysRemaining, 7);
    assert.match(posts[0].text, /client secret expires in 7 days/);

    const digest = await dispatchNotification('daily_digest', {
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/x/messages',
      webhookChannel: 'google_chat',
      timezone: 'Asia_Kolkata',
      dateKey: '2026-12-11',
      events: [],
      http
    });
    assert.equal(digest.sent, true);
    assert.match(posts[1].text, /Daily Digest/);

    const unknown = await dispatchNotification('mystery', { webhookUrl: 'https://example.com', http });
    assert.deepEqual(unknown, { sent: false, reason: 'unknown notification type: mystery' });
    assert.equal(posts.length, 2);
  });

  it('retries once on HTTP 429 and reports sent: false on non-2xx responses', async () => {
    let attempts = 0;
    const retryHttp = {
      post: async () => {
        attempts += 1;
        return { statusCode: attempts === 1 ? 429 : 200 };
      }
    };
    const summary = { bucketKey: '2026-12-11T18:30', clustersScanned: 1, actionsApplied: 1, dryRunCount: 0, skippedCount: 0, errorCount: 0 };
    const retried = await sendWebhookNotification({
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/x/messages',
      summary,
      executions: [],
      http: retryHttp,
      retryDelayMs: 0
    });
    assert.equal(retried.sent, true);
    assert.equal(attempts, 2);

    const failHttp = { post: async () => ({ statusCode: 400 }) };
    const failed = await sendWebhookNotification({
      webhookUrl: 'https://chat.googleapis.com/v1/spaces/x/messages',
      summary,
      executions: [],
      http: failHttp,
      retryDelayMs: 0
    });
    assert.equal(failed.sent, false);
    assert.equal(failed.statusCode, 400);
    assert.equal(failed.reason, 'Webhook HTTP 400');
  });
});
