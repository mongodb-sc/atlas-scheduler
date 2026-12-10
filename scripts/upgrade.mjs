#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DEFAULT_CONFIG } = require('../src/constants');
const { computeUpgradePlan } = require('../src/installerCore');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const APP_SERVICES_V3 = 'https://services.cloud.mongodb.com/api/admin/v3.0';
const TARGET_FUNCTIONS = ['runScheduler', 'previewUpcomingEvents', 'getAuditHistory'];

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

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\nAtlas Tag Scheduler — In-Place Upgrader (Target v${pkg.version})${dryRun ? ' [DRY RUN]' : ''}\n`);

    const projectId = process.env.SCHEDULER_PROJECT_ID || (await rl.question('Scheduler State Project ID: ')).trim();
    const pubKey = process.env.ATLAS_INSTALL_PUBLIC_KEY || (await rl.question('Admin Programmatic API Public Key: ')).trim();
    const privKey = process.env.ATLAS_INSTALL_PRIVATE_KEY || (await rl.question('Admin Programmatic API Private Key: ')).trim();

    const token = await appServicesLogin(pubKey, privKey);
    const apps = await appServicesFetch(token, `/groups/${projectId}/apps?product=atlas`);
    const app = (apps || []).find((a) => a.name === 'Triggers') || apps[0];
    if (!app) throw new Error(`No Atlas Triggers app found in project ${projectId}`);

    const existingFns = await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/functions`);
    const existingVals = await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/values`);

    const versionVal = existingVals.find((v) => v.name === 'SCHEDULER_VERSION');
    const configVal = existingVals.find((v) => v.name === 'SCHEDULER_CONFIG');
    const existingConfig = configVal ? configVal.value : {};

    const plan = computeUpgradePlan({
      currentVersion: versionVal ? versionVal.value : 'unknown',
      targetVersion: pkg.version,
      existingFunctions: existingFns.map((f) => f.name),
      targetFunctions: TARGET_FUNCTIONS,
      existingConfig,
      defaultConfig: DEFAULT_CONFIG
    });

    console.log('Upgrade Plan:');
    console.log(`  Version:            ${plan.fromVersion} -> ${plan.toVersion}`);
    console.log(`  Functions to add:   ${plan.functionsToCreate.join(', ') || '(none)'}`);
    console.log(`  Functions to update:${plan.functionsToUpdate.join(', ') || '(none)'}`);
    console.log(`  New config keys:    ${plan.addedConfigKeys.join(', ') || '(none)'}`);
    console.log(`  Touches Secrets:    NO (preserved)`);
    console.log(`  Touches M0 State:   NO (preserved)\n`);

    if (dryRun) {
      console.log('Dry-run complete. Re-run without --dry-run to apply atomically.');
      return;
    }

    // Open atomic Deployment Draft
    const draft = await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/drafts`, {
      method: 'POST',
      body: {}
    });

    const fnByName = Object.fromEntries(existingFns.map((f) => [f.name, f]));
    for (const fnName of TARGET_FUNCTIONS) {
      const source = fs.readFileSync(path.join(rootDir, 'atlas-app', 'functions', `${fnName}.js`), 'utf8');
      if (fnByName[fnName]) {
        await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/functions/${fnByName[fnName]._id}`, {
          method: 'PUT',
          body: { name: fnName, source, private: false, run_as_system: true }
        });
      } else {
        await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/functions`, {
          method: 'POST',
          body: { name: fnName, source, private: false, run_as_system: true }
        });
      }
    }

    // Non-destructive config update if new keys were added
    if (plan.addedConfigKeys.length > 0 && configVal) {
      await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/values/${configVal._id}`, {
        method: 'PUT',
        body: { name: 'SCHEDULER_CONFIG', value: plan.mergedConfig, from_secret: false }
      });
    }

    // Update SCHEDULER_VERSION
    if (versionVal) {
      await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/values/${versionVal._id}`, {
        method: 'PUT',
        body: { name: 'SCHEDULER_VERSION', value: pkg.version, from_secret: false }
      });
    } else {
      await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/values`, {
        method: 'POST',
        body: { name: 'SCHEDULER_VERSION', value: pkg.version, from_secret: false }
      });
    }

    // Deploy Draft atomically
    await appServicesFetch(token, `/groups/${projectId}/apps/${app._id}/drafts/${draft._id}/deployment`, {
      method: 'POST',
      body: { name: `Upgrade to v${pkg.version}` }
    });

    console.log(`Successfully upgraded Atlas Tag Scheduler to v${pkg.version}!`);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\nUpgrade failed:', err.message);
  process.exit(1);
});
