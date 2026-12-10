#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { computeUpgradePlan } = require('../src/installerCore');
const P = require('../src/provisioning');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const APP_SERVICES_V3 = 'https://services.cloud.mongodb.com/api/admin/v3.0';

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
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\nAtlas Scheduler — In-Place Upgrader (target v${pkg.version})${dryRun ? ' [DRY RUN]' : ''}\n`);

    const projectId = process.env.SCHEDULER_PROJECT_ID || (await rl.question('Scheduler State Project ID: ')).trim();
    const pubKey = process.env.ATLAS_INSTALL_PUBLIC_KEY || (await rl.question('Admin Programmatic API Public Key: ')).trim();
    const privKey = process.env.ATLAS_INSTALL_PRIVATE_KEY || (await rl.question('Admin Programmatic API Private Key: ')).trim();

    const token = await appServicesLogin(pubKey, privKey);
    const apps = (await appServicesFetch(token, `/groups/${projectId}/apps?product=atlas`)) || [];
    const app = apps.find((a) => a.name === 'Triggers');
    if (!app) throw new Error(`No "Triggers" app found in project ${projectId}; refusing to guess. Re-run install if this project was never set up.`);

    const base = `/groups/${projectId}/apps/${app._id}`;
    const [existingFns, existingTriggers] = await Promise.all([
      appServicesFetch(token, `${base}/functions`),
      appServicesFetch(token, `${base}/triggers`)
    ]);

    // The Values API does not return stored content, so the runtime (not this script) merges
    // new bundled defaults under the operator's SCHEDULER_CONFIG. We never rewrite that value.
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
      targetFunctions: P.RUNTIME_FUNCTIONS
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
    console.log('  SCHEDULER_CONFIG:    NOT rewritten; new defaults apply automatically (customer keys win)');
    console.log('  Touches Secrets:     NO (preserved)');
    console.log('  Touches M0 State:    NO (preserved)');
    console.log(`  Trigger schedule:    ${existingTriggers.some((t) => t.name === P.TRIGGER_NAME) ? 'kept as-is' : 'will be created'}\n`);

    if (dryRun) {
      console.log('Dry-run complete. Re-run without --dry-run to apply atomically.');
      return;
    }

    const fnSource = (name) => fs.readFileSync(path.join(rootDir, 'atlas-app', 'functions', `${name}.js`), 'utf8');
    const crud = (collection) => ({
      list: () => appServicesFetch(token, `${base}/${collection}`),
      create: (body) => appServicesFetch(token, `${base}/${collection}`, { method: 'POST', body }),
      update: (id, body) => appServicesFetch(token, `${base}/${collection}/${id}`, { method: 'PUT', body })
    });
    const functionsApi = crud('functions');
    const valuesApi = crud('values');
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
