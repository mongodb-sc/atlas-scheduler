#!/usr/bin/env node
'use strict';

/**
 * Grant the existing Atlas Scheduler runtime Service Account (`atlas-scheduler-runtime`)
 * `Project Cluster Manager` on all (or selected) projects in the Atlas organization
 * without re-running the full installer or rotating credentials.
 */

import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../src/provisioning');

const ATLAS_API_BASE = 'https://cloud.mongodb.com/api/atlas/v2';
const ATLAS_ACCEPT = 'application/vnd.atlas.2025-03-12+json';
const STATE_PROJECT_DEFAULT = 'atlas-scheduler';

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function parseDigestHeader(header) {
  const params = {};
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]+)"|([^,\s]+))/g;
  let m;
  while ((m = re.exec(header)) !== null) params[m[1]] = m[2] || m[3];
  return params;
}

async function atlasV2DigestFetch(url, { method = 'GET', publicKey, privateKey, body } = {}) {
  const headers = { Accept: ATLAS_ACCEPT };
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (payload !== undefined) headers['Content-Type'] = 'application/json';

  const initResp = await fetch(url, { method, headers, body: payload });
  if (initResp.status !== 401) {
    const txt = await initResp.text();
    if (!initResp.ok) throw new Error(`Atlas v2 ${method} ${url} failed (${initResp.status}): ${txt}`);
    return txt ? JSON.parse(txt) : {};
  }

  const wwwAuth = initResp.headers.get('www-authenticate') || '';
  const d = parseDigestHeader(wwwAuth);
  const uri = new URL(url).pathname + new URL(url).search;
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  const ha1 = md5(`${publicKey}:${d.realm}:${privateKey}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = d.qop ? 'auth' : undefined;
  const response = qop
    ? md5(`${ha1}:${d.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5(`${ha1}:${d.nonce}:${ha2}`);

  const authHeader =
    `Digest username="${publicKey}", realm="${d.realm}", nonce="${d.nonce}", uri="${uri}", response="${response}"` +
    (d.opaque ? `, opaque="${d.opaque}"` : '') +
    (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '');

  const authResp = await fetch(url, {
    method,
    headers: { ...headers, Authorization: authHeader },
    body: payload
  });
  const txt = await authResp.text();
  if (!authResp.ok) throw new Error(`Atlas v2 ${method} ${url} failed (${authResp.status}): ${txt}`);
  return txt ? JSON.parse(txt) : {};
}

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=== Atlas Scheduler — Grant Runtime Service Account to Projects ===\n');

    const orgId = process.env.ATLAS_ORG_ID || (await rl.question('Atlas Organization ID: ')).trim();
    const publicKey = process.env.ATLAS_PUBLIC_KEY || (await rl.question('Org Owner API Public Key (used locally only): ')).trim();
    const privateKey = process.env.ATLAS_PRIVATE_KEY || (await rl.question('Org Owner API Private Key (used locally only): ')).trim();
    if (!orgId || !publicKey || !privateKey) {
      throw new Error('ATLAS_ORG_ID, ATLAS_PUBLIC_KEY, and ATLAS_PRIVATE_KEY are required.');
    }

    const digestApi = {
      get: (path) => atlasV2DigestFetch(`${ATLAS_API_BASE}${path}`, { method: 'GET', publicKey, privateKey }),
      post: (path, body) => atlasV2DigestFetch(`${ATLAS_API_BASE}${path}`, { method: 'POST', publicKey, privateKey, body })
    };

    const saList = await digestApi.get(`/orgs/${orgId}/serviceAccounts?itemsPerPage=100`);
    const sa = (saList.results || []).find((s) => s.name === P.RUNTIME_SA_NAME);
    if (!sa || !sa.clientId) {
      throw new Error(`Runtime Service Account "${P.RUNTIME_SA_NAME}" not found in org ${orgId}. Run "npm run install:atlas" first.`);
    }
    console.log(`Found Service Account "${P.RUNTIME_SA_NAME}" (clientId: ${sa.clientId}).`);

    const projList = await digestApi.get(`/orgs/${orgId}/groups?itemsPerPage=500`);
    const allProjects = projList.results || [];
    const stateProject = allProjects.find((p) => p.name === STATE_PROJECT_DEFAULT);

    const excludeInput = process.env.SCHEDULER_EXCLUDE_PROJECTS !== undefined
      ? process.env.SCHEDULER_EXCLUDE_PROJECTS
      : (await rl.question('Projects to exclude (comma-separated names or IDs, blank for none; "atlas-scheduler" is always excluded): ')).trim();

    const { toGrant, excluded } = P.selectProjectsForGrant(allProjects, {
      stateProjectId: stateProject ? stateProject.id : null,
      excludeInput
    });

    if (toGrant.length === 0) {
      console.log('No eligible projects to grant.');
      return;
    }

    console.log(`\nGranting GROUP_CLUSTER_MANAGER to ${toGrant.length} project(s)...`);
    const results = await P.grantServiceAccountToProjects(digestApi, { clientId: sa.clientId, projects: toGrant });
    for (const r of results) {
      console.log(`  [${r.status}] ${r.name} (${r.id})${r.error ? ' — ' + r.error : ''}`);
    }
    if (excluded.length > 0) {
      console.log(`Excluded: ${excluded.map((p) => p.name).join(', ')}`);
    }

    const failed = results.filter((r) => r.status === 'failed');
    if (failed.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\nFailed:', err.message);
  process.exit(1);
});
