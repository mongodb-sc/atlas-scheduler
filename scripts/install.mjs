#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import crypto from 'node:crypto';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DEFAULT_CONFIG, APP_SERVICES_REGIONS, OUTBOUND_IP_DOCS_URL } = require('../src/constants');
const { intersectAppAndM0Regions, findNearestM0Region } = require('../src/installerCore');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const ATLAS_V2 = 'https://cloud.mongodb.com/api/atlas/v2';
const APP_SERVICES_V3 = 'https://services.cloud.mongodb.com/api/admin/v3.0';
const ACCEPT_V2 = 'application/vnd.atlas.2025-03-12+json';

// Minimal RFC 2617 HTTP Digest helper for local install-time Atlas Admin API v2 calls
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
  const uri = new URL(url).pathname + new URL(url).search;
  const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
  const ha1 = md5(`${publicKey}:${realm}:${privateKey}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
  const authHeader =
    `Digest username="${publicKey}", realm="${realm}", nonce="${nonce}", uri="${uri}", ` +
    `qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;

  const r2 = await fetch(url, {
    method,
    headers: { ...headers, Authorization: authHeader },
    body: bodyStr
  });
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
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`App Services ${method} ${relPath} failed (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

async function printOutboundIps(provider) {
  console.log('\n============================================================');
  console.log('IMPORTANT: Atlas Functions Outbound IP Access List');
  console.log('============================================================');
  console.log('If your Atlas Organization has "Require IP Access List for the');
  console.log('Atlas Administration API" enabled (ON by default), you MUST add');
  console.log('Atlas Functions outbound IPs to your runtime Service Account /');
  console.log('API Key access list.');
  console.log(`\nOfficial MongoDB IP List Docs: ${OUTBOUND_IP_DOCS_URL}`);
  try {
    const res = await fetch(`${ATLAS_V2}/unauth/controlPlaneIPAddresses`, { headers: { Accept: ACCEPT_V2 } });
    const data = await res.json();
    const provKey = provider.toLowerCase();
    const ips = new Set();
    const gateways = Array.isArray(data) ? data : (data.results || [data]);
    for (const gw of gateways) {
      const outMap = gw?.outbound?.[provKey] || gw?.ips?.outbound?.[provKey] || {};
      for (const list of Object.values(outMap)) {
        if (Array.isArray(list)) list.forEach((ip) => ips.add(ip));
      }
    }
    if (ips.size > 0) {
      console.log(`\nCurrent Atlas Control Plane Outbound IPs (${provider}):`);
      console.log([...ips].join(', '));
    }
  } catch {
    console.log('\n(Could not fetch live controlPlaneIPAddresses; use the official docs URL above.)');
  }
  console.log('============================================================\n');
}

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\nAtlas Tag Scheduler v${pkg.version} — Automated Installer\n`);

    const orgId = process.env.ATLAS_ORG_ID || (await rl.question('Atlas Organization ID: ')).trim();
    const installPub = process.env.ATLAS_INSTALL_PUBLIC_KEY || (await rl.question('Install-time Programmatic API Public Key (not stored in Atlas): ')).trim();
    const installPriv = process.env.ATLAS_INSTALL_PRIVATE_KEY || (await rl.question('Install-time Programmatic API Private Key (not stored in Atlas): ')).trim();

    console.log('\nAuthenticating with Atlas App Services Admin API...');
    const token = await appServicesLogin(installPub, installPriv);

    // Fetch live App Services regions (fallback to curated catalog)
    let appRegions = APP_SERVICES_REGIONS.map((r) => ({ id: r.id, cloud_provider: r.provider.toLowerCase(), name: r.label }));
    try {
      const live = await appServicesFetch(token, '/provider_regions');
      if (Array.isArray(live) && live.length > 0) appRegions = live;
    } catch {
      // use curated fallback
    }

    const providerChoice = (
      process.env.SCHEDULER_PROVIDER ||
      (await rl.question('\nSelect Cloud Provider (AWS / AZURE / GCP) [AWS]: ')) ||
      'AWS'
    ).trim().toUpperCase();

    // Ensure or create dedicated state project
    const stateProjectName = process.env.SCHEDULER_PROJECT_NAME || 'atlas-tag-scheduler';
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

    // Query M0-eligible regions for chosen provider
    let m0AtlasRegions = [];
    try {
      const regResp = await atlasV2DigestFetch(
        `${ATLAS_V2}/groups/${stateProject.id}/clusters/provider/regions?providers=${providerChoice}&tier=M0`,
        { publicKey: installPub, privateKey: installPriv }
      );
      for (const p of regResp.results || []) {
        for (const sz of p.instanceSizes || []) {
          if (sz.name === 'M0' || sz.name === 'FREE') {
            for (const ar of sz.availableRegions || []) m0AtlasRegions.push(ar.name);
          }
        }
      }
    } catch {
      // If tier filter differs, fall back to all mapped regions for provider
      m0AtlasRegions = APP_SERVICES_REGIONS.filter((r) => r.provider === providerChoice).map((r) => r.atlasRegion);
    }

    const { m0Supported, nonM0Supported } = intersectAppAndM0Regions(appRegions, providerChoice, m0AtlasRegions);
    console.log(`\nSupported ${providerChoice} regions (Atlas App Services + Free M0):`);
    m0Supported.forEach((r, idx) => console.log(`  [${idx + 1}] ${r.label} (${r.id})`));
    if (nonM0Supported.length > 0) {
      console.log(`  [0] Show ${nonM0Supported.length} App Services region(s) without M0 support`);
    }

    let chosenRegion = m0Supported[0];
    let m0TargetRegion = chosenRegion ? chosenRegion.atlasRegion : null;
    let existingClusterName = process.env.SCHEDULER_EXISTING_CLUSTER || '';

    if (!process.env.SCHEDULER_REGION) {
      const ans = (await rl.question(`Choose region number [1]: `)).trim() || '1';
      if (ans === '0' && nonM0Supported.length > 0) {
        console.log('\nRegions without M0 support:');
        nonM0Supported.forEach((r, idx) => console.log(`  [${idx + 1}] ${r.label} (${r.id})`));
        const nonIdx = parseInt((await rl.question('Choose region number [1]: ')).trim() || '1', 10) - 1;
        chosenRegion = nonM0Supported[Math.max(0, nonIdx)];
        const nearest = findNearestM0Region(providerChoice, chosenRegion.atlasRegion, m0AtlasRegions);
        console.log(`\nWarning: ${chosenRegion.id} does not support M0 free clusters.`);
        console.log(`  [1] Place M0 state cluster in nearest ${providerChoice} M0 region (${nearest?.atlasRegion}, ~${nearest?.distanceKm} km)`);
        console.log(`  [2] Link an existing cluster in project "${stateProjectName}"`);
        const strat = (await rl.question('Choose state cluster option [1]: ')).trim() || '1';
        if (strat === '2') {
          existingClusterName = (await rl.question('Existing cluster name in state project: ')).trim();
        } else {
          m0TargetRegion = nearest?.atlasRegion;
        }
      } else {
        const idx = parseInt(ans, 10) - 1;
        chosenRegion = m0Supported[Math.max(0, Math.min(idx, m0Supported.length - 1))];
        m0TargetRegion = chosenRegion.atlasRegion;
      }
    }

    // Provision M0 state cluster if not using existing cluster
    const stateClusterName = existingClusterName || 'scheduler-state';
    if (!existingClusterName) {
      const clustersResp = await atlasV2DigestFetch(`${ATLAS_V2}/groups/${stateProject.id}/clusters`, {
        publicKey: installPub,
        privateKey: installPriv
      });
      const existing = (clustersResp.results || []).find((c) => c.name === stateClusterName);
      if (!existing) {
        console.log(`\nProvisioning M0 state cluster "${stateClusterName}" in ${providerChoice}/${m0TargetRegion}...`);
        await atlasV2DigestFetch(`${ATLAS_V2}/groups/${stateProject.id}/clusters`, {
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
      } else {
        console.log(`Reusing existing state cluster "${stateClusterName}".`);
      }
    }

    // Collect least-privilege runtime credentials (stored in Atlas Secrets)
    const runtimeAuth = (
      process.env.RUNTIME_AUTH_MODE ||
      (await rl.question('\nRuntime Auth Mode — [1] Service Account (OAuth2, Recommended) or [2] API Key (Digest) [1]: ')) ||
      '1'
    ).trim();

    const secrets = {};
    if (runtimeAuth === '2' || runtimeAuth === 'digest') {
      secrets.ATLAS_PUBLIC_KEY = process.env.RUNTIME_PUBLIC_KEY || (await rl.question('Runtime API Public Key: ')).trim();
      secrets.ATLAS_PRIVATE_KEY = process.env.RUNTIME_PRIVATE_KEY || (await rl.question('Runtime API Private Key: ')).trim();
    } else {
      secrets.ATLAS_CLIENT_ID = process.env.RUNTIME_CLIENT_ID || (await rl.question('Runtime Service Account Client ID: ')).trim();
      secrets.ATLAS_CLIENT_SECRET = process.env.RUNTIME_CLIENT_SECRET || (await rl.question('Runtime Service Account Client Secret: ')).trim();
    }

    // Create or find Triggers App
    const apps = await appServicesFetch(token, `/groups/${stateProject.id}/apps?product=atlas`);
    let app = (apps || []).find((a) => a.name === 'Triggers') || apps[0];
    if (!app) {
      console.log(`\nCreating Atlas Triggers app in ${chosenRegion.id}...`);
      app = await appServicesFetch(token, `/groups/${stateProject.id}/apps?product=atlas`, {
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
    }

    // Create Secrets & Values
    for (const [name, value] of Object.entries(secrets)) {
      await appServicesFetch(token, `/groups/${stateProject.id}/apps/${app._id}/secrets`, {
        method: 'POST',
        body: { name, value }
      }).catch(() => {});
      await appServicesFetch(token, `/groups/${stateProject.id}/apps/${app._id}/values`, {
        method: 'POST',
        body: { name, value: name, from_secret: true }
      }).catch(() => {});
    }

    const initialConfig = {
      ...DEFAULT_CONFIG,
      excludedProjectIds: [stateProject.id]
    };
    const presets = JSON.parse(fs.readFileSync(path.join(rootDir, 'atlas-app', 'values', 'SCHEDULER_PRESETS.json'), 'utf8'));
    const staticValues = {
      ATLAS_ORG_ID: orgId,
      SCHEDULER_CONFIG: initialConfig,
      SCHEDULER_PRESETS: presets,
      SCHEDULER_VERSION: pkg.version
    };
    for (const [name, value] of Object.entries(staticValues)) {
      await appServicesFetch(token, `/groups/${stateProject.id}/apps/${app._id}/values`, {
        method: 'POST',
        body: { name, value, from_secret: false }
      }).catch(() => {});
    }

    // Deploy Functions
    const fnNames = ['runScheduler', 'previewUpcomingEvents', 'getAuditHistory'];
    let runSchedulerFnId = null;
    for (const fnName of fnNames) {
      const source = fs.readFileSync(path.join(rootDir, 'atlas-app', 'functions', `${fnName}.js`), 'utf8');
      const created = await appServicesFetch(token, `/groups/${stateProject.id}/apps/${app._id}/functions`, {
        method: 'POST',
        body: { name: fnName, source, private: false, run_as_system: true }
      });
      if (fnName === 'runScheduler') runSchedulerFnId = created._id;
    }

    // Create Scheduled Trigger (every 15 minutes)
    await appServicesFetch(token, `/groups/${stateProject.id}/apps/${app._id}/triggers`, {
      method: 'POST',
      body: {
        name: 'atlasTagSchedulerTrigger',
        type: 'SCHEDULED',
        disabled: false,
        config: { schedule: '*/15 * * * *' },
        event_processors: {
          FUNCTION: { config: { function_id: runSchedulerFnId, function_name: 'runScheduler' } }
        }
      }
    });

    console.log('\nInstallation complete! (Scheduler starts in dryRun: true mode for safety.)');
    await printOutboundIps(providerChoice);
    console.log('Next steps:');
    console.log('  1. Add the outbound IPs above to your runtime Service Account / API Key access list.');
    console.log('  2. Run previewUpcomingEvents() in the Atlas UI Function Console to inspect your 7-day schedule.');
    console.log('  3. When ready for live mutations, set dryRun: false in the SCHEDULER_CONFIG Atlas Value.\n');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\nInstall failed:', err.message);
  process.exit(1);
});
