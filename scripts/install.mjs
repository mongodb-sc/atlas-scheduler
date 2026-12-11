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
const { DEFAULT_CONFIG, APP_SERVICES_REGIONS, OUTBOUND_IP_DOCS_URL } = require('../src/constants');
const {
  intersectAppAndM0Regions,
  findNearestM0Region,
  resolveRegionOverride,
  extractRegionOutboundIps,
  buildBulkAccessListEntries
} = require('../src/installerCore');
const P = require('../src/provisioning');
const { isSupportedTimezone } = require('../src/timezone');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const ATLAS_V2 = 'https://cloud.mongodb.com/api/atlas/v2';
const APP_SERVICES_V3 = 'https://services.cloud.mongodb.com/api/admin/v3.0';
const ACCEPT_V2 = 'application/vnd.atlas.2025-03-12+json';
const STATE_CLUSTER_DEFAULT = 'scheduler-state';

// Minimal RFC 2617 HTTP Digest helper for install-time Atlas Admin API v2 calls.
// Throws on any non-2xx response; never returns an error object as success.
async function atlasV2DigestFetch(url, { method = 'GET', body, publicKey, privateKey }) {
  const headers = { Accept: ACCEPT_V2, 'Content-Type': 'application/json' };
  const bodyStr = body ? JSON.stringify(body) : undefined;
  const r1 = await fetch(url, { method, headers, body: bodyStr });
  if (r1.status !== 401) {
    const data = await r1.json().catch(() => ({}));
    if (!r1.ok) throw new Error(`Atlas v2 ${method} ${url} failed (${r1.status}): ${JSON.stringify(data)}`);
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

  const r2 = await fetch(url, { method, headers: { ...headers, Authorization: authHeader }, body: bodyStr });
  const data = await r2.json().catch(() => ({}));
  if (!r2.ok) throw new Error(`Atlas v2 ${method} ${url} failed (${r2.status}): ${JSON.stringify(data)}`);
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
  // 204 No Content (PUT/DELETE) yields no JSON; that is success, not an error.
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

/**
 * Adds the region's Atlas Functions outbound IPs to the runtime Service Account's access list.
 * Returns true only when every IP was accepted; the caller decides whether that is fatal.
 */
async function configureOutboundIps({ orgId, clientId, appRegionId, publicKey, privateKey }) {
  console.log('\n============================================================');
  console.log('Atlas Functions Outbound IP Access List');
  console.log('============================================================');
  console.log(`Official MongoDB IP List Docs: ${OUTBOUND_IP_DOCS_URL}`);

  const res = await fetch(`${ATLAS_V2}/unauth/controlPlaneIPAddresses`, { headers: { Accept: ACCEPT_V2 } });
  if (!res.ok) throw new Error(`controlPlaneIPAddresses returned ${res.status}`);
  const { ips, matchedRegion } = extractRegionOutboundIps(await res.json(), appRegionId);
  if (ips.length === 0) throw new Error(`No outbound IPs returned for ${appRegionId}; see ${OUTBOUND_IP_DOCS_URL}`);

  console.log(`Region filter: ${matchedRegion ? `${appRegionId} (${ips.length} IPs)` : `all provider regions (${ips.length} IPs)`}`);
  console.log(`IPs: ${ips.join(', ')}`);

  const entries = buildBulkAccessListEntries(ips);
  try {
    // Check existing access list so re-runs only add missing IPs (avoids 409 ADDRESS_ALREADY_IN_ACCESS_LIST).
    const existingResp = await atlasV2DigestFetch(
      `${ATLAS_V2}/orgs/${orgId}/serviceAccounts/${clientId}/accessList?itemsPerPage=500`,
      { publicKey, privateKey }
    ).catch(() => ({ results: [] }));
    const existingSet = new Set();
    for (const r of existingResp.results || []) {
      if (r.cidrBlock) existingSet.add(r.cidrBlock);
      if (r.ipAddress) {
        existingSet.add(r.ipAddress);
        existingSet.add(`${r.ipAddress}/32`);
      }
    }
    const missing = entries.filter((e) => !existingSet.has(e.cidrBlock || e.ipAddress));
    if (missing.length === 0) {
      console.log(`All ${entries.length} IP(s) are already in Service Account ${clientId}'s API access list.`);
      console.log('============================================================\n');
      return true;
    }
    await atlasV2DigestFetch(`${ATLAS_V2}/orgs/${orgId}/serviceAccounts/${clientId}/accessList`, {
      method: 'POST',
      body: missing,
      publicKey,
      privateKey
    });
    console.log(`Bulk-added ${missing.length} new IP(s) (${entries.length - missing.length} already present) to Service Account ${clientId}'s API access list.`);
    console.log('============================================================\n');
    return true;
  } catch (err) {
    console.log(`\nCould NOT add IPs to the Service Account automatically: ${err.message}`);
    console.log('Run this once to add them (the Service Account cannot call the Admin API until this is done):\n');
    console.log(
      `curl -X POST "${ATLAS_V2}/orgs/${orgId}/serviceAccounts/${clientId}/accessList" \\\n` +
        `  -H "Accept: ${ACCEPT_V2}" -H "Content-Type: application/json" \\\n` +
        `  -d '${JSON.stringify(entries)}'`
    );
    console.log('============================================================\n');
    return false;
  }
}

async function waitForClusterIdle({ projectId, clusterName, publicKey, privateKey }) {
  return P.pollUntil({
    label: `cluster "${clusterName}" to reach IDLE`,
    timeoutMs: 25 * 60 * 1000,
    intervalMs: 30 * 1000,
    check: async () => {
      const cluster = await atlasV2DigestFetch(`${ATLAS_V2}/groups/${projectId}/clusters/${clusterName}`, {
        publicKey,
        privateKey
      });
      console.log(`  cluster "${clusterName}" state: ${cluster.stateName}`);
      if (cluster.stateName === 'IDLE') return cluster;
      if (cluster.stateName === 'DELETING' || cluster.stateName === 'DELETED') {
        throw new Error(`cluster "${clusterName}" is ${cluster.stateName}`);
      }
      return null;
    }
  });
}

function assertRegionSupportsCluster(region) {
  if (!region || !region.atlasRegion) throw new Error('No region selected for the state cluster.');
}

async function main() {
  const rl = createPrompter({ input, output });
  try {
    console.log(`\nAtlas Scheduler v${pkg.version} — Automated Installer\n`);

    const orgId = process.env.ATLAS_ORG_ID || (await rl.ask('Atlas Organization ID: ')).trim();
    const installPub = process.env.ATLAS_INSTALL_PUBLIC_KEY || (await rl.askSecret('Install-time Programmatic API Public Key (not stored in Atlas): ')).trim();
    const installPriv = process.env.ATLAS_INSTALL_PRIVATE_KEY || (await rl.askSecret('Install-time Programmatic API Private Key (not stored in Atlas): ')).trim();

    console.log('\nAuthenticating with Atlas App Services Admin API...');
    const token = await appServicesLogin(installPub, installPriv);

    // Live App Services regions, falling back to the curated catalog.
    let appRegions = APP_SERVICES_REGIONS.map((r) => ({ id: r.id, cloud_provider: r.provider.toLowerCase(), name: r.label }));
    try {
      const live = await appServicesFetch(token, '/provider_regions');
      if (Array.isArray(live) && live.length > 0) appRegions = live;
    } catch (err) {
      console.log(`Using curated region list (live list unavailable: ${err.message})`);
    }

    const providerChoice = (
      process.env.SCHEDULER_PROVIDER ||
      (await rl.ask('\nSelect Cloud Provider (AWS / AZURE / GCP) [AWS]: ')) ||
      'AWS'
    ).trim().toUpperCase();

    // 1. Dedicated state project (find-or-create by name).
    const stateProjectName = process.env.SCHEDULER_PROJECT_NAME || 'atlas-scheduler';
    const existingGroups = await atlasV2DigestFetch(`${ATLAS_V2}/orgs/${orgId}/groups`, {
      publicKey: installPub,
      privateKey: installPriv
    });
    let stateProject = (existingGroups.results || []).find((g) => g.name === stateProjectName);
    if (!stateProject) {
      console.log(`Creating dedicated project "${stateProjectName}"...`);
      stateProject = await atlasV2DigestFetch(`${ATLAS_V2}/groups`, {
        method: 'POST',
        body: { name: stateProjectName, orgId },
        publicKey: installPub,
        privateKey: installPriv
      });
    } else {
      console.log(`Reusing existing project "${stateProjectName}" (${stateProject.id}).`);
    }
    const projectId = stateProject.id;

    // 2. M0-eligible regions for the chosen provider.
    let m0AtlasRegions = [];
    try {
      const regResp = await atlasV2DigestFetch(
        `${ATLAS_V2}/groups/${projectId}/clusters/provider/regions?providers=${providerChoice}&tier=M0`,
        { publicKey: installPub, privateKey: installPriv }
      );
      for (const p of regResp.results || []) {
        for (const sz of p.instanceSizes || []) {
          if (sz.name === 'M0' || sz.name === 'FREE') {
            for (const ar of sz.availableRegions || []) m0AtlasRegions.push(ar.name);
          }
        }
      }
    } catch (err) {
      console.log(`M0 region query failed (${err.message}); falling back to the curated catalog.`);
      m0AtlasRegions = APP_SERVICES_REGIONS.filter((r) => r.provider === providerChoice).map((r) => r.atlasRegion);
    }

    const { m0Supported, nonM0Supported } = intersectAppAndM0Regions(appRegions, providerChoice, m0AtlasRegions);
    if (m0Supported.length === 0 && nonM0Supported.length === 0) {
      throw new Error(`No App Services regions are available for ${providerChoice}.`);
    }
    console.log(`\nSupported ${providerChoice} regions (App Services + Free M0):`);
    m0Supported.forEach((r, idx) => console.log(`  [${idx + 1}] ${r.label} (${r.id})`));
    if (nonM0Supported.length > 0) {
      console.log(`  [0] Show ${nonM0Supported.length} App Services region(s) without M0 support`);
    }

    let chosenRegion = m0Supported[0];
    let m0TargetRegion = chosenRegion ? chosenRegion.atlasRegion : null;
    let existingClusterName = process.env.SCHEDULER_EXISTING_CLUSTER || '';

    if (!process.env.SCHEDULER_REGION) {
      const ans = (await rl.ask('Choose region number [1]: ')).trim() || '1';
      if (ans === '0' && nonM0Supported.length > 0) {
        console.log('\nRegions without M0 support:');
        nonM0Supported.forEach((r, idx) => console.log(`  [${idx + 1}] ${r.label} (${r.id})`));
        const nonIdx = parseInt((await rl.ask('Choose region number [1]: ')).trim() || '1', 10) - 1;
        chosenRegion = nonM0Supported[Math.max(0, Math.min(nonIdx, nonM0Supported.length - 1))];
        const nearest = findNearestM0Region(providerChoice, chosenRegion.atlasRegion, m0AtlasRegions);
        console.log(`\nWarning: ${chosenRegion.id} does not support M0 free clusters.`);
        console.log(`  [1] Place M0 state cluster in nearest ${providerChoice} M0 region (${nearest?.atlasRegion}, ~${nearest?.distanceKm} km)`);
        console.log(`  [2] Link an existing cluster in project "${stateProjectName}"`);
        const strat = (await rl.ask('Choose state cluster option [1]: ')).trim() || '1';
        if (strat === '2') {
          existingClusterName = (await rl.ask('Existing cluster name in state project: ')).trim();
        } else {
          m0TargetRegion = nearest?.atlasRegion;
        }
      } else {
        const idx = parseInt(ans, 10) - 1;
        chosenRegion = m0Supported[Math.max(0, Math.min(idx, m0Supported.length - 1))];
        m0TargetRegion = chosenRegion.atlasRegion;
      }
    } else {
      // Non-interactive: apply the override explicitly (never silently fall back to the first region).
      chosenRegion = resolveRegionOverride(process.env.SCHEDULER_REGION, m0Supported);
      m0TargetRegion = chosenRegion.atlasRegion;
    }
    assertRegionSupportsCluster(chosenRegion);

    // 3. M0 state cluster (find-or-create), then wait for IDLE before anything links to it.
    const stateClusterName = existingClusterName || STATE_CLUSTER_DEFAULT;
    if (!existingClusterName) {
      const clustersResp = await atlasV2DigestFetch(`${ATLAS_V2}/groups/${projectId}/clusters`, {
        publicKey: installPub,
        privateKey: installPriv
      });
      const existing = (clustersResp.results || []).find((c) => c.name === stateClusterName);
      if (existing) {
        console.log(`Reusing existing state cluster "${stateClusterName}".`);
      } else {
        console.log(`\nProvisioning M0 state cluster "${stateClusterName}" in ${providerChoice}/${m0TargetRegion}...`);
        await atlasV2DigestFetch(`${ATLAS_V2}/groups/${projectId}/clusters`, {
          method: 'POST',
          body: {
            name: stateClusterName,
            clusterType: 'REPLICASET',
            replicationSpecs: [
              {
                regionConfigs: [
                  {
                    providerName: 'TENANT',
                    backingProviderName: providerChoice,
                    regionName: m0TargetRegion,
                    priority: 7,
                    electableSpecs: { instanceSize: 'M0' }
                  }
                ]
              }
            ]
          },
          publicKey: installPub,
          privateKey: installPriv
        });
      }
    }
    console.log(`Waiting for "${stateClusterName}" to become IDLE (typically a few minutes)...`);
    await waitForClusterIdle({ projectId, clusterName: stateClusterName, publicKey: installPub, privateKey: installPriv });

    // 4. Runtime credentials.
    const runtimeAuth = (
      process.env.RUNTIME_AUTH_MODE ||
      (await rl.ask('\nRuntime Auth — [1] Auto-create least-privilege Service Account (Recommended), [2] Existing Service Account, [3] Existing API Key [1]: ')) ||
      '1'
    ).trim();

    const secrets = {};
    let runtimeClientId = null;
    let runtimeSecretExpiresAt = null;
    if (runtimeAuth === '3' || runtimeAuth === 'digest') {
      secrets.ATLAS_PUBLIC_KEY = process.env.RUNTIME_PUBLIC_KEY || (await rl.askSecret('Runtime API Public Key: ')).trim();
      secrets.ATLAS_PRIVATE_KEY = process.env.RUNTIME_PRIVATE_KEY || (await rl.askSecret('Runtime API Private Key: ')).trim();
    } else if (runtimeAuth === '2') {
      secrets.ATLAS_CLIENT_ID = process.env.RUNTIME_CLIENT_ID || (await rl.askSecret('Runtime Service Account Client ID: ')).trim();
      secrets.ATLAS_CLIENT_SECRET = process.env.RUNTIME_CLIENT_SECRET || (await rl.askSecret('Runtime Service Account Client Secret: ')).trim();
      runtimeClientId = secrets.ATLAS_CLIENT_ID;
    } else {
      console.log('\nEnsuring least-privilege runtime Service Account (ORG_READ_ONLY)...');
      const sa = await P.ensureRuntimeServiceAccount(
        {
          get: (p) => atlasV2DigestFetch(`${ATLAS_V2}${p}`, { publicKey: installPub, privateKey: installPriv }),
          post: (p, body) =>
            atlasV2DigestFetch(`${ATLAS_V2}${p}`, { method: 'POST', body, publicKey: installPub, privateKey: installPriv }),
          del: (p) => atlasV2DigestFetch(`${ATLAS_V2}${p}`, { method: 'DELETE', publicKey: installPub, privateKey: installPriv })
        },
        orgId
      );
      console.log(`${sa.created ? 'Created' : 'Reused'} Service Account "${P.RUNTIME_SA_NAME}" (${sa.clientId}); fresh secret minted.`);
      runtimeClientId = sa.clientId;
      runtimeSecretExpiresAt = sa.expiresAt || null;
      secrets.ATLAS_CLIENT_ID = sa.clientId;
      secrets.ATLAS_CLIENT_SECRET = sa.secret;
      const lifetimeHours = P.issuedLifetimeHours(sa.expiresAt, new Date());
      if (lifetimeHours != null && lifetimeHours + 1 < P.RUNTIME_SA_SECRET_HOURS) {
        console.log(
          `Warning: Atlas issued this client secret until ${sa.expiresAt} ` +
            `(about ${Math.round(lifetimeHours)} hours), shorter than the ${P.RUNTIME_SA_SECRET_HOURS} hours requested. ` +
            'Organization setting maxServiceAccountSecretValidityInHours caps new secrets (8–8760). ' +
            'Raise it and re-run the installer to get a longer secret.'
        );
      } else if (sa.expiresAt) {
        console.log(`Runtime client secret expires at ${sa.expiresAt}.`);
      }
    }

    // 5. Triggers app (find by name only; never guess at an unrelated app).
    const apps = (await appServicesFetch(token, `/groups/${projectId}/apps?product=atlas`)) || [];
    let app = apps.find((a) => a.name === 'Triggers');
    const appWasCreatedThisRun = !app;
    if (!app) {
      console.log(`\nCreating Atlas Triggers app in ${chosenRegion.id}...`);
      app = await appServicesFetch(token, `/groups/${projectId}/apps?product=atlas`, {
        method: 'POST',
        body: {
          name: 'Triggers',
          provider_region: chosenRegion.id,
          location: chosenRegion.location,
          deployment_model: 'LOCAL',
          data_source: {
            name: 'mongodb-atlas',
            type: 'mongodb-atlas',
            config: { clusterName: stateClusterName }
          }
        }
      });
    } else {
      console.log(`Reusing existing Triggers app (${app._id}).`);
    }
    if (!app || !app._id) throw new Error('App Services did not return an app _id for the Triggers app.');

    // 5b. Default timezone & optional notification channel (Slack, Google Chat, Teams, Discord, Generic)
    let defaultTimezone = (process.env.SCHEDULER_DEFAULT_TZ || '').trim();
    if (!defaultTimezone) {
      const tzInput = (
        await rl.ask('\nDefault timezone for daily 9 AM digest & fallback (e.g. UTC, Asia_Kolkata, America_New_York) [UTC]: ')
      ).trim();
      defaultTimezone = tzInput || 'UTC';
    }
    if (!isSupportedTimezone(defaultTimezone)) {
      console.log(`Unrecognized timezone "${defaultTimezone}"; falling back to UTC.`);
      defaultTimezone = 'UTC';
    }

    const CHANNEL_OPTIONS = [
      { id: 'slack', label: 'Slack (Incoming Webhook)' },
      { id: 'google_chat', label: 'Google Chat / Google Space (Incoming Webhook)' },
      { id: 'teams', label: 'Microsoft Teams (Incoming Webhook / Workflow)' },
      { id: 'discord', label: 'Discord (Webhook)' },
      { id: 'generic', label: 'Generic HTTPS Webhook (JSON)' },
      { id: 'skip', label: 'Skip (configure later)' }
    ];
    let webhookChannel = 'auto';
    let webhookUrl = (process.env.SCHEDULER_WEBHOOK_URL || '').trim();
    if (!webhookUrl) {
      console.log('\nNotification channel for run alerts & daily 9 AM 24h digest:');
      CHANNEL_OPTIONS.forEach((opt, i) => console.log(`  ${i + 1}. ${opt.label}`));
      const chRaw = (await rl.ask(`Select channel [1-${CHANNEL_OPTIONS.length}, default ${CHANNEL_OPTIONS.length} (Skip)]: `)).trim();
      const chIdx = chRaw ? Number(chRaw) - 1 : CHANNEL_OPTIONS.length - 1;
      const chosenChannel = CHANNEL_OPTIONS[chIdx] || CHANNEL_OPTIONS[CHANNEL_OPTIONS.length - 1];
      if (chosenChannel.id !== 'skip') {
        webhookChannel = chosenChannel.id;
        const enteredUrl = (await rl.askSecret(`Enter ${chosenChannel.label} https:// Webhook URL: `)).trim();
        if (enteredUrl && enteredUrl.startsWith('https://')) {
          webhookUrl = enteredUrl;
        } else if (enteredUrl) {
          console.log('Webhook URL must start with https:// — skipping webhook setup for now.');
          webhookChannel = 'auto';
        }
      }
    }
    if (webhookUrl) {
      secrets.WEBHOOK_URL = webhookUrl;
    }

    // 6. All App Services changes go into one deployment draft, deployed atomically.
    const base = `/groups/${projectId}/apps/${app._id}`;
    const fnSources = Object.fromEntries(
      P.RUNTIME_FUNCTIONS.map((name) => [
        name,
        fs.readFileSync(path.join(rootDir, 'atlas-app', 'functions', `${name}.js`), 'utf8')
      ])
    );
    const presets = JSON.parse(fs.readFileSync(path.join(rootDir, 'atlas-app', 'values', 'SCHEDULER_PRESETS.json'), 'utf8'));
    const initialConfig = {
      ...DEFAULT_CONFIG,
      defaultTimezone,
      webhookChannel,
      excludedProjectIds: [projectId],
      clientSecretExpiresAt: runtimeSecretExpiresAt
    };

    const crud = (collection) => ({
      list: () => appServicesFetch(token, `${base}/${collection}`),
      create: (body) => appServicesFetch(token, `${base}/${collection}`, { method: 'POST', body }),
      update: (id, body) => appServicesFetch(token, `${base}/${collection}/${id}`, { method: 'PUT', body })
    });
    const secretsApi = crud('secrets');
    const valuesApi = crud('values');
    const functionsApi = crud('functions');
    const triggersApi = crud('triggers');

    // App Services can open a draft on a brand-new app (POST /drafts then returns 409).
    // Discard only that auto-draft; never discard a draft on a pre-existing app.
    const clearLeftover = await P.clearDraftForFreshApp({
      getDraft: () =>
        appServicesFetch(token, `${base}/drafts`).catch((err) => {
          if (/\(404\)/.test(err.message)) return null;
          throw err;
        }),
      discardDraft: (d) => appServicesFetch(token, `${base}/drafts/${d._id}`, { method: 'DELETE' }),
      appWasCreatedThisRun
    });
    if (clearLeftover.discarded) console.log(`Discarded auto-created draft ${clearLeftover.draftId} on the new Triggers app.`);

    const draft = await P.runInDeploymentDraft({
      createDraft: () => appServicesFetch(token, `${base}/drafts`, { method: 'POST', body: {} }),
      discardDraft: (d) => appServicesFetch(token, `${base}/drafts/${d._id}`, { method: 'DELETE' }),
      deploy: (d, name) => appServicesFetch(token, `${base}/drafts/${d._id}/deployment`, { method: 'POST', body: { name } }),
      deployName: `Install atlas-scheduler v${pkg.version}`,
      apply: async () => {
        console.log('\nApplying configuration to the Triggers app (draft)...');

        for (const [name, value] of Object.entries(secrets)) {
          await P.upsertByName({ ...secretsApi, name, body: { name, value } });
          console.log(`  secret  ${name}`);
        }

        await P.upsertByName({
          ...valuesApi,
          name: 'ATLAS_ORG_ID',
          body: P.buildPlainValueBody('ATLAS_ORG_ID', orgId)
        });
        for (const name of Object.keys(secrets)) {
          await P.upsertByName({ ...valuesApi, name, body: P.buildSecretValueBody(name) });
        }
        // Operator-editable values: create if missing, never overwrite customer edits.
        await P.upsertByName({
          ...valuesApi,
          name: 'SCHEDULER_CONFIG',
          body: P.buildPlainValueBody('SCHEDULER_CONFIG', initialConfig),
          updateIfExists: false
        });
        // A re-run mints a new secret, so record that secret's expiry without touching other settings.
        if (runtimeSecretExpiresAt) {
          const listedValues = (await valuesApi.list()) || [];
          const configMeta = listedValues.find((v) => v.name === 'SCHEDULER_CONFIG');
          if (configMeta && configMeta._id) {
            const detail = await appServicesFetch(token, `${base}/values/${configMeta._id}`);
            const current = detail && detail.value && typeof detail.value === 'object' && !Array.isArray(detail.value)
              ? detail.value
              : {};
            if (current.clientSecretExpiresAt !== runtimeSecretExpiresAt) {
              await valuesApi.update(
                configMeta._id,
                P.buildPlainValueBody('SCHEDULER_CONFIG', { ...current, clientSecretExpiresAt: runtimeSecretExpiresAt })
              );
              console.log(`  value SCHEDULER_CONFIG clientSecretExpiresAt=${runtimeSecretExpiresAt}`);
            }
          }
        }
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

        const fnIds = {};
        for (const name of P.RUNTIME_FUNCTIONS) {
          const res = await P.upsertByName({ ...functionsApi, name, body: P.buildFunctionBody(name, fnSources[name]) });
          fnIds[name] = res.id;
          console.log(`  function ${name} (${res.action})`);
        }
        if (!fnIds.runScheduler) throw new Error('runScheduler function id is unknown; cannot attach the trigger.');

        const trig = await P.upsertByName({
          ...triggersApi,
          name: P.TRIGGER_NAME,
          body: P.buildScheduledTriggerBody({ functionId: fnIds.runScheduler })
        });
        console.log(`  trigger ${P.TRIGGER_NAME} (${trig.action}, every 15 min)`);
        return { fnIds };
      }
    });
    console.log(`Deployed draft ${draft.draftId}.`);

    // 7. Post-deploy verification: fail loudly if App Services does not show what we intended.
    const [fns, trigs, vals, secs] = await Promise.all([
      appServicesFetch(token, `${base}/functions`),
      appServicesFetch(token, `${base}/triggers`),
      appServicesFetch(token, `${base}/values`),
      appServicesFetch(token, `${base}/secrets`)
    ]);
    const gaps = P.findInstallGaps(
      { functions: fns, triggers: trigs, values: vals, secrets: secs },
      {
        functions: P.RUNTIME_FUNCTIONS,
        trigger: P.TRIGGER_NAME,
        values: [
          { name: 'ATLAS_ORG_ID', fromSecret: false },
          { name: 'SCHEDULER_CONFIG', fromSecret: false },
          { name: 'SCHEDULER_PRESETS', fromSecret: false },
          { name: 'SCHEDULER_VERSION', fromSecret: false },
          ...Object.keys(secrets).map((name) => ({ name, fromSecret: true }))
        ],
        secrets: Object.keys(secrets)
      }
    );
    if (gaps.length > 0) {
      throw new Error(`Post-deploy verification failed:\n  - ${gaps.join('\n  - ')}`);
    }
    console.log('Verified: functions, trigger, values, and secrets are deployed.');

    // 8. Runtime Service Account IP access list (required by Atlas "IP Access List for the Administration API").
    let ipsOk = true;
    if (runtimeClientId) {
      ipsOk = await configureOutboundIps({
        orgId,
        clientId: runtimeClientId,
        appRegionId: chosenRegion.id,
        publicKey: installPub,
        privateKey: installPriv
      });
    }

    // 9. Optionally grant the runtime Service Account "Project Cluster Manager" across existing org projects.
    let autoGrantedProjects = false;
    if (runtimeClientId) {
      const otherProjects = (existingGroups.results || []).filter((g) => g.id !== projectId);
      if (otherProjects.length > 0) {
        console.log(`Found ${otherProjects.length} other project(s) in this organization:`);
        otherProjects.forEach((p) => console.log(`  - ${p.name} (${p.id})`));
        const grantChoice = (
          process.env.SCHEDULER_AUTO_GRANT_PROJECTS ||
          (await rl.ask(
            '\nGrant runtime Service Account "Project Cluster Manager" on all projects now? [1] Yes (with optional exclusions), [2] No, grant manually [1]: '
          )) ||
          '1'
        ).trim();

        if (grantChoice === '1' || grantChoice.toLowerCase() === 'yes' || grantChoice.toLowerCase() === 'true') {
          const excludeInput =
            process.env.SCHEDULER_EXCLUDE_PROJECTS !== undefined
              ? process.env.SCHEDULER_EXCLUDE_PROJECTS
              : (await rl.ask('Optional: comma-separated project names or IDs to exclude (press Enter for none): ')).trim();

          const { toGrant, excluded } = P.selectProjectsForGrant(existingGroups.results || [], {
            stateProjectId: projectId,
            excludeInput
          });
          if (excluded.length > 0) {
            console.log(`Excluding: ${excluded.map((p) => `${p.name} (${p.id})`).join(', ')}`);
          }
          if (toGrant.length === 0) {
            console.log('No projects left to grant after exclusions.');
          } else {
            const grantResults = await P.grantServiceAccountToProjects(
              {
                post: (p, body) =>
                  atlasV2DigestFetch(`${ATLAS_V2}${p}`, {
                    method: 'POST',
                    body,
                    publicKey: installPub,
                    privateKey: installPriv
                  })
              },
              { clientId: runtimeClientId, projects: toGrant }
            );
            for (const r of grantResults) {
              if (r.status === 'granted') {
                console.log(`  granted          ${r.name} (${r.id})`);
              } else if (r.status === 'already_assigned') {
                console.log(`  already assigned ${r.name} (${r.id})`);
              } else {
                console.log(`  FAILED           ${r.name} (${r.id}): ${r.error}`);
              }
            }
            autoGrantedProjects = true;
          }
        }
      }
    }

    if (ipsOk) {
      console.log('\nInstallation complete! The scheduler starts in dryRun: true mode for safety.');
    } else {
      console.log('\nInstallation deployed, but the Service Account IP access list is NOT set. Runtime calls will fail until you run the curl above.');
      process.exitCode = 1;
    }
    console.log('Next steps:');
    if (!autoGrantedProjects) {
      console.log('  1. Grant the runtime Service Account "Project Cluster Manager" on each project you want scheduled.');
      console.log('  2. Run previewUpcomingEvents() in the Atlas UI Function Console to inspect your 7-day schedule.');
      console.log('  3. When ready for live mutations, set dryRun: false in the SCHEDULER_CONFIG Atlas Value.');
    } else {
      console.log('  1. Run previewUpcomingEvents() in the Atlas UI Function Console to inspect your 7-day schedule.');
      console.log('  2. When ready for live mutations, set dryRun: false in the SCHEDULER_CONFIG Atlas Value.');
    }
    console.log(
      `\nNote: Atlas Scheduler will NOT manage clusters in newly created projects until you grant the runtime Service Account (${P.RUNTIME_SA_NAME}) the "Project Cluster Manager" role on those new projects (or re-run npm run install:atlas).\n`
    );
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\nInstall failed:', err.message);
  process.exit(1);
});
