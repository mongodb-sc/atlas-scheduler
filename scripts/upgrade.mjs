#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPrompter } = require('../src/prompt');
const { computeUpgradePlan, mergeConfigNonDestructively } = require('../src/installerCore');
const { DEFAULT_CONFIG } = require('../src/constants');
const { isSupportedTimezone } = require('../src/timezone');
const P = require('../src/provisioning');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const APP_SERVICES_V3 = 'https://services.cloud.mongodb.com/api/admin/v3.0';
const ATLAS_V2 = 'https://cloud.mongodb.com/api/atlas/v2';
const ACCEPT_V2 = 'application/vnd.atlas.2025-03-12+json';

async function atlasV2DigestFetch(url, { method = 'GET', publicKey, privateKey }) {
  const headers = { Accept: ACCEPT_V2, 'Content-Type': 'application/json' };
  const r1 = await fetch(url, { method, headers });
  if (r1.status !== 401) {
    const data = await r1.json().catch(() => ({}));
    if (!r1.ok) throw new Error(`Atlas v2 ${method} ${url} failed (${r1.status})`);
    return data;
  }
  const wwwAuth = r1.headers.get('www-authenticate') || '';
  const parseParam = (name) => {
    const m = new RegExp(`${name}="([^"]+)"`).exec(wwwAuth);
    return m ? m[1] : '';
  };
  const realm = parseParam('realm');
  const nonce = parseParam('nonce');
  const qop = parseParam('qop') || 'auth';
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const parsed = new URL(url);
  const uri = parsed.pathname + parsed.search;
  const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
  const ha1 = md5(`${publicKey}:${realm}:${privateKey}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
  const authHeader =
    `Digest username="${publicKey}", realm="${realm}", nonce="${nonce}", uri="${uri}", ` +
    `qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
  const r2 = await fetch(url, { method, headers: { ...headers, Authorization: authHeader } });
  const data = await r2.json().catch(() => ({}));
  if (!r2.ok) throw new Error(`Atlas v2 ${method} ${url} failed (${r2.status})`);
  return data;
}

async function appServicesLogin(publicKey, privateKey) {
  const res = await fetch(`${APP_SERVICES_V3}/auth/providers/mongodb-cloud/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ username: publicKey, apiKey: privateKey })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`App Services Admin API login failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

async function appServicesFetch(token, relPath, { method = 'GET', body } = {}) {
  const res = await fetch(`${APP_SERVICES_V3}${relPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!res.ok) throw new Error(`App Services ${method} ${relPath} failed (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const rl = createPrompter({ input, output });
  try {
    console.log(`\nAtlas Scheduler — In-Place Upgrader (target v${pkg.version})${dryRun ? ' [DRY RUN]' : ''}\n`);

    const projectId = process.env.SCHEDULER_PROJECT_ID || (await rl.ask('Scheduler State Project ID: ')).trim();
    const pubKey = process.env.ATLAS_INSTALL_PUBLIC_KEY || (await rl.askSecret('Admin Programmatic API Public Key: ')).trim();
    const privKey = process.env.ATLAS_INSTALL_PRIVATE_KEY || (await rl.askSecret('Admin Programmatic API Private Key: ')).trim();

    const token = await appServicesLogin(pubKey, privKey);
    const apps = (await appServicesFetch(token, `/groups/${projectId}/apps?product=atlas`)) || [];
    const app = apps.find((a) => a.name === 'Triggers');
    if (!app) throw new Error(`No "Triggers" app found in project ${projectId}; refusing to guess. Re-run install if this project was never set up.`);

    const base = `/groups/${projectId}/apps/${app._id}`;
    const [existingFns, existingTriggers, existingValues, existingSecrets] = await Promise.all([
      appServicesFetch(token, `${base}/functions`),
      appServicesFetch(token, `${base}/triggers`),
      appServicesFetch(token, `${base}/values`),
      appServicesFetch(token, `${base}/secrets`)
    ]);

    // Try to read the stored SCHEDULER_CONFIG plain value so we can prompt only for newly added keys
    // and merge non-destructively (existing customer keys always win).
    let existingConfig = null;
    const configValMeta = (existingValues || []).find((v) => v.name === 'SCHEDULER_CONFIG');
    if (configValMeta && configValMeta._id) {
      try {
        const valDetail = await appServicesFetch(token, `${base}/values/${configValMeta._id}`);
        if (valDetail && valDetail.value && typeof valDetail.value === 'object' && !Array.isArray(valDetail.value)) {
          existingConfig = valDetail.value;
        }
      } catch {
        existingConfig = null;
      }
    }

    let activeSecretExpiresAt = null;
    const orgValMeta = (existingValues || []).find((v) => v.name === 'ATLAS_ORG_ID');
    if (orgValMeta && orgValMeta._id && pubKey && privKey) {
      try {
        const orgDetail = await appServicesFetch(token, `${base}/values/${orgValMeta._id}`);
        const orgId = typeof orgDetail.value === 'string' ? orgDetail.value : null;
        if (orgId) {
          const listed = await atlasV2DigestFetch(
            `${ATLAS_V2}/orgs/${orgId}/serviceAccounts?itemsPerPage=100`,
            { publicKey: pubKey, privateKey: privKey }
          );
          activeSecretExpiresAt = P.readActiveRuntimeSecretExpiry(listed);
        }
      } catch (err) {
        console.log(`Could not read runtime client secret expiry (${err.message}). The reminder stays unset until the next install.`);
      }
    }

    const hasWebhookSecret = (existingSecrets || []).some((s) => s.name === 'WEBHOOK_URL');
    const missingConfigInfo = existingConfig
      ? mergeConfigNonDestructively(existingConfig, DEFAULT_CONFIG)
      : { merged: null, addedKeys: [] };

    // Installed version is read from the deployed runScheduler source (GET returns `source`).
    // The version string alone can't tell builds apart (it stays 1.0.0 across fixes), so also
    // compare the full deployed source with the local build.
    const deployedRun = existingFns.find((f) => f.name === 'runScheduler');
    let installedVersion = null;
    let deployedMatchesLocal = null;
    if (deployedRun) {
      const fnDetail = await appServicesFetch(token, `${base}/functions/${deployedRun._id}`);
      installedVersion = P.parseBundleVersion(fnDetail.source);
      const localSource = fs.readFileSync(path.join(rootDir, 'atlas-app', 'functions', 'runScheduler.js'), 'utf8');
      deployedMatchesLocal = fnDetail.source === localSource;
    }

    const plan = computeUpgradePlan({
      currentVersion: installedVersion,
      targetVersion: pkg.version,
      existingFunctions: existingFns.map((f) => f.name),
      targetFunctions: P.RUNTIME_FUNCTIONS,
      existingConfig: existingConfig || {},
      defaultConfig: DEFAULT_CONFIG
    });

    console.log('Upgrade plan:');
    console.log(`  Target version:      v${plan.toVersion} (installed: ${plan.fromVersion})`);
    console.log(
      `  Deployed code:       ${
        deployedMatchesLocal === null
          ? 'unknown (no runScheduler found)'
          : deployedMatchesLocal
            ? 'MATCHES local build (nothing to change)'
            : 'DIFFERS from local build (upgrade will push the new code)'
      }`
    );
    console.log(`  Functions to create: ${plan.functionsToCreate.join(', ') || '(none)'}`);
    console.log(`  Functions to update: ${plan.functionsToUpdate.join(', ') || '(none)'}`);
    console.log(
      `  New config keys:     ${
        existingConfig
          ? missingConfigInfo.addedKeys.join(', ') || '(none — all keys present)'
          : '(unreadable via API — runtime defaults apply automatically; existing keys untouched)'
      }`
    );
    console.log(`  WEBHOOK_URL secret:  ${hasWebhookSecret ? 'already configured (preserved)' : 'not set (will offer to configure)'}`);
    console.log(`  Runtime secret expiry: ${activeSecretExpiresAt || '(unknown — reminder stays unset)'}`);
    console.log('  Touches Secrets:     NO (preserved)');
    console.log('  Touches M0 State:    NO (preserved)');
    console.log(`  Trigger schedule:    ${existingTriggers.some((t) => t.name === P.TRIGGER_NAME) ? 'kept as-is' : 'will be created'}\n`);

    if (dryRun) {
      console.log('Dry-run complete. Re-run without --dry-run to apply atomically.');
      return;
    }

    // Prompt only for newly introduced settings that were not configured in a previous install/upgrade.
    const promptOverrides = {};
    if (existingConfig && missingConfigInfo.addedKeys.includes('defaultTimezone')) {
      let tz = (process.env.SCHEDULER_DEFAULT_TZ || '').trim();
      if (!tz) {
        tz = (
          await rl.ask('New setting — Default timezone for daily 9 AM digest & fallback (e.g. UTC, Asia_Kolkata, America_New_York) [UTC]: ')
        ).trim() || 'UTC';
      }
      if (!isSupportedTimezone(tz)) {
        console.log(`Unrecognized timezone "${tz}"; falling back to UTC.`);
        tz = 'UTC';
      }
      promptOverrides.defaultTimezone = tz;
    }

    let newWebhookUrl = '';
    if (!hasWebhookSecret) {
      const CHANNEL_OPTIONS = [
        { id: 'slack', label: 'Slack (Incoming Webhook)' },
        { id: 'google_chat', label: 'Google Chat / Google Space (Incoming Webhook)' },
        { id: 'teams', label: 'Microsoft Teams (Incoming Webhook / Workflow)' },
        { id: 'discord', label: 'Discord (Webhook)' },
        { id: 'generic', label: 'Generic HTTPS Webhook (JSON)' },
        { id: 'skip', label: 'Skip (keep unconfigured)' }
      ];
      newWebhookUrl = (process.env.SCHEDULER_WEBHOOK_URL || '').trim();
      if (!newWebhookUrl) {
        console.log('\nNew setting — Notification channel for run alerts & daily 9 AM 24h digest:');
        CHANNEL_OPTIONS.forEach((opt, i) => console.log(`  ${i + 1}. ${opt.label}`));
        const chRaw = (await rl.ask(`Select channel [1-${CHANNEL_OPTIONS.length}, default ${CHANNEL_OPTIONS.length} (Skip)]: `)).trim();
        const chIdx = chRaw ? Number(chRaw) - 1 : CHANNEL_OPTIONS.length - 1;
        const chosen = CHANNEL_OPTIONS[chIdx] || CHANNEL_OPTIONS[CHANNEL_OPTIONS.length - 1];
        if (chosen.id !== 'skip') {
          const entered = (await rl.askSecret(`Enter ${chosen.label} https:// Webhook URL: `)).trim();
          if (entered && entered.startsWith('https://')) {
            newWebhookUrl = entered;
            promptOverrides.webhookChannel = chosen.id;
          } else if (entered) {
            console.log('Webhook URL must start with https:// — skipping webhook setup.');
          }
        }
      }
    }

    const configBase = existingConfig && (missingConfigInfo.addedKeys.length > 0 || Object.keys(promptOverrides).length > 0)
      ? { ...missingConfigInfo.merged, ...promptOverrides }
      : null;
    let updatedConfig = configBase;
    if (
      existingConfig &&
      activeSecretExpiresAt &&
      existingConfig.clientSecretExpiresAt !== activeSecretExpiresAt
    ) {
      updatedConfig = { ...(configBase || missingConfigInfo.merged), clientSecretExpiresAt: activeSecretExpiresAt };
    }

    const fnSource = (name) => fs.readFileSync(path.join(rootDir, 'atlas-app', 'functions', `${name}.js`), 'utf8');
    const crud = (collection) => ({
      list: () => appServicesFetch(token, `${base}/${collection}`),
      create: (body) => appServicesFetch(token, `${base}/${collection}`, { method: 'POST', body }),
      update: (id, body) => appServicesFetch(token, `${base}/${collection}/${id}`, { method: 'PUT', body })
    });
    const functionsApi = crud('functions');
    const valuesApi = crud('values');
    const secretsApi = crud('secrets');
    const triggersApi = crud('triggers');

    const result = await P.runInDeploymentDraft({
      createDraft: () => appServicesFetch(token, `${base}/drafts`, { method: 'POST', body: {} }),
      discardDraft: (d) => appServicesFetch(token, `${base}/drafts/${d._id}`, { method: 'DELETE' }),
      deploy: (d, name) => appServicesFetch(token, `${base}/drafts/${d._id}/deployment`, { method: 'POST', body: { name } }),
      deployName: `Upgrade to v${pkg.version}`,
      apply: async () => {
        const fnIds = {};
        for (const name of P.RUNTIME_FUNCTIONS) {
          const res = await P.upsertByName({ ...functionsApi, name, body: P.buildFunctionBody(name, fnSource(name)) });
          fnIds[name] = res.id;
          console.log(`  function ${name} (${res.action})`);
        }

        if (newWebhookUrl) {
          await P.upsertByName({ ...secretsApi, name: 'WEBHOOK_URL', body: { name: 'WEBHOOK_URL', value: newWebhookUrl } });
          await P.upsertByName({ ...valuesApi, name: 'WEBHOOK_URL', body: P.buildSecretValueBody('WEBHOOK_URL') });
          console.log('  secret+value WEBHOOK_URL (configured)');
        }

        if (updatedConfig) {
          await P.upsertByName({
            ...valuesApi,
            name: 'SCHEDULER_CONFIG',
            body: P.buildPlainValueBody('SCHEDULER_CONFIG', updatedConfig)
          });
          console.log(`  value SCHEDULER_CONFIG (added missing keys: ${missingConfigInfo.addedKeys.join(', ') || 'overrides'})`);
        }

        // Presets: create if missing only; customer edits are preserved.
        const presets = JSON.parse(fs.readFileSync(path.join(rootDir, 'atlas-app', 'values', 'SCHEDULER_PRESETS.json'), 'utf8'));
        await P.upsertByName({
          ...valuesApi,
          name: 'SCHEDULER_PRESETS',
          body: P.buildPlainValueBody('SCHEDULER_PRESETS', presets),
          updateIfExists: false
        });

        await P.upsertByName({
          ...valuesApi,
          name: 'SCHEDULER_VERSION',
          body: P.buildPlainValueBody('SCHEDULER_VERSION', pkg.version)
        });

        // Trigger: create only if missing. Never reset a schedule the operator may have edited.
        if (!existingTriggers.some((t) => t.name === P.TRIGGER_NAME)) {
          await P.upsertByName({
            ...triggersApi,
            name: P.TRIGGER_NAME,
            body: P.buildScheduledTriggerBody({ functionId: fnIds.runScheduler }),
            updateIfExists: false
          });
          console.log(`  trigger ${P.TRIGGER_NAME} (created)`);
        }
        return fnIds;
      }
    });
    console.log(`Deployed draft ${result.draftId}.`);

    const [fns, trigs, vals] = await Promise.all([
      appServicesFetch(token, `${base}/functions`),
      appServicesFetch(token, `${base}/triggers`),
      appServicesFetch(token, `${base}/values`)
    ]);
    const gaps = P.findInstallGaps(
      { functions: fns, triggers: trigs, values: vals, secrets: [] },
      {
        functions: P.RUNTIME_FUNCTIONS,
        trigger: P.TRIGGER_NAME,
        values: [
          { name: 'SCHEDULER_VERSION', fromSecret: false },
          { name: 'SCHEDULER_CONFIG', fromSecret: false },
          { name: 'SCHEDULER_PRESETS', fromSecret: false }
        ],
        secrets: []
      }
    );
    if (gaps.length > 0) {
      throw new Error(`Post-deploy verification failed:\n  - ${gaps.join('\n  - ')}`);
    }

    console.log(`\nUpgraded Atlas Scheduler to v${pkg.version}. Secrets and the state cluster were not modified.`);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\nUpgrade failed:', err.message);
  process.exit(1);
});
