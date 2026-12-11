# Atlas Tag Scheduler — Requirements Specification (v1.1)

## 1. Overview
**Atlas Tag Scheduler** is a 100% serverless, tag-driven MongoDB Atlas cluster scheduler running exclusively on **MongoDB Atlas Triggers & Functions** (Atlas App Services). It automatically **pauses/resumes**, **scales up/down**, and **modifies cluster parameters** on repeatable or one-time schedules across an Atlas organization, with built-in **7-day upcoming event previews**, **audit state persistence**, and **enterprise security guardrails**.

---

## 2. Platform, Deployment Regions & Architecture
- **Runtime:** MongoDB Atlas Scheduled Triggers, Atlas Functions, Values, and Secrets — zero external servers or third-party schedulers.
- **User-Selectable Cloud Provider & Region (Strictly Atlas App Services / Triggers Supported):**
  - During installation, users select their preferred **Cloud Provider** (`AWS`, `Azure`, or `GCP`) and **Region** from **only** the regions actually supported by Atlas App Services / Triggers:
    - **AWS:** `aws-us-east-1`, `aws-us-west-2`, `aws-us-east-2`, `aws-eu-central-1`, `aws-eu-west-1`, `aws-eu-west-2`, `aws-ap-southeast-1`, `aws-ap-southeast-2`, `aws-ap-south-1`, `aws-sa-east-1`
    - **Azure:** `azure-eastus2`, `azure-westus`, `azure-westeurope`, `azure-eastasia`, `azure-southeastasia`
    - **GCP:** `gcp-us-central1`, `gcp-us-east4`, `gcp-us-west1`, `gcp-europe-west1`, `gcp-asia-south1`
  - The installer also queries `GET https://services.cloud.mongodb.com/api/admin/v3.0/provider_regions` live when authenticating to ensure the menu stays accurate against Atlas's current catalog, falling back to the curated list above.
  - **M0 Eligibility Filter (applies to the state cluster):** Because the M0 state cluster must sit in the same cloud provider and region as the Triggers deployment, the installer also queries `GET /api/atlas/v2/groups/{groupId}/clusters/provider/regions?providers=<AWS|AZURE|GCP>&tier=<free tier value>` (the Atlas Admin API "Return All Cloud Provider Regions" endpoint) and intersects the result with the App Services list. The tier value must be confirmed against the live API during implementation (Atlas docs use "Free" for M0).
    - **Default picker:** shows only regions that are supported by **both** Atlas App Services and Atlas Free (M0) clusters.
    - **Non-M0 regions (App Services only):** hidden behind an explicit "Show regions without M0 support" toggle. Selecting one requires an explicit choice between (a) **Nearest-M0 fallback**: the state cluster is placed in the geographically nearest M0 region of the same provider, with a warning that audit writes will cross regions; or (b) **Existing cluster**: the user links an existing M10+ dedicated cluster located in the state project (see Section 2 correction below).
    - The App Services → Atlas region-name mapping (e.g., `aws-us-east-1` → `US_EAST_1`, `azure-eastus2` → `US_EAST_2`) is a static table in the installer, validated at runtime against the `availableRegions` response. Any App Services region without a verified mapping is not offered.
    - Region proximity for the nearest-M0 fallback uses a static table of approximate geographic coordinates per Atlas region (no `Intl` dependency).
- **Auto-Provisioned M0 State & Audit Cluster:**
  - During setup, `scripts/install.mjs` creates a dedicated Atlas Project (default: `atlas-scheduler`, idempotent if it already exists) and provisions an **M0 Free Tier** cluster (`scheduler-state`, `providerName: "TENANT"`) in the **same cloud provider and region** as the chosen Triggers deployment. If the chosen region does not host M0, the installer applies the M0 eligibility rules in Section 2 (nearest-M0 fallback with warning, or an existing state-project cluster).
  - Links the M0 cluster as the `mongodb-atlas` data source for the Triggers app and automatically adds its project ID to `excludedProjectIds`.
  - **Bring-Your-Own Cluster Option (corrected):** A user-supplied **connection string is NOT supported**. Atlas App Services linked data sources must be clusters in the same Atlas project as the Triggers app, and Atlas Functions cannot connect to clusters in other projects with a MongoDB driver (accessed only via `context.services.get("mongodb-atlas")`). The BYO option is therefore: link an **existing cluster in the state project** (any tier, including M10+ in any region) via its `clusterName`. This is also the path for org M0 quota limits.
- **Atlas Function Runtime Constraints:**
  - **Zero-dependency pure-JS timezone & DST engine** (Atlas Functions lack `Intl` / `Intl.DateTimeFormat`).
  - **Batched M0 operations & soft 240s runtime budget** to stay safely under Atlas Functions' 300s runtime / 350 MB RAM / 1,000 async-op limits.

---

## 3. Authentication, Security & Outbound IP Access List
### 3.1 Two-Credential Separation (Least Privilege)
1. **Install-Time Credential (Local Only — Never Stored in Atlas):**
   - A Programmatic API Key used locally by `scripts/install.mjs` to create the project/M0 cluster (Atlas Admin API v2) and deploy the Triggers app (`services.cloud.mongodb.com/api/admin/v3.0`, which requires API key login). Never saved inside Atlas Secrets.
2. **Runtime Credential (Stored in Atlas Secrets):**
   - **OAuth2 Service Account (Recommended):** `ATLAS_CLIENT_ID` + `ATLAS_CLIENT_SECRET` granted **only** `Organization Read Only` + `Project Cluster Manager` on target projects (no `Organization Owner`, no `Project Owner` on application projects). The installer requests a 365-day secret (8760 hours, the Atlas maximum) and stores its expiry as `SCHEDULER_CONFIG.clientSecretExpiresAt`. While that expiry is within `clientSecretReminderDays` (default 30), each local day the scheduler sends one webhook reminder to re-run the installer. The secret is not rotated automatically. An organization cap (`maxServiceAccountSecretValidityInHours`, 8–8760) can force a shorter secret; the installer warns when Atlas returns one.
   - **Programmatic API Key (Legacy HTTP Digest):** `ATLAS_PUBLIC_KEY` + `ATLAS_PRIVATE_KEY` using `context.http` native `digestAuth: true`.
   - Auto-detects configured credentials with optional explicit `AUTH_MODE` (`oauth` | `digest`).

### 3.2 Outbound IP Access List Visibility & Configuration
- Atlas enables **"Require IP Access List for the Atlas Administration API"** by default on organizations.
- During deployment, `scripts/install.mjs` MUST:
  1. Fetch the current outbound IPs for the user's selected cloud provider/region from `GET https://cloud.mongodb.com/api/atlas/v2/unauth/controlPlaneIPAddresses`.
  2. Display the exact outbound IP addresses to the user alongside the official MongoDB documentation link (`https://www.mongodb.com/docs/atlas/atlas-ui/triggers/functions/security`) explaining where to find and maintain the authoritative IP list for their API keys / Service Account.
  3. Optionally offer to add those IPs directly to the runtime Service Account's API Access List via Atlas Admin API v2 (never recommending `0.0.0.0/0` or disabling org IP access lists).

### 3.3 Security Guardrails Against Tag-Based Abuse
- **Default `dryRun: true`** on fresh install until the operator reviews `previewUpcomingEvents` and flips `dryRun: false`.
- **Production Protection (`protectedTags`):** Configurable list of cluster tags (e.g., `environment: production`, `env: prod`) where destructive actions (`pause` or all mutations) are blocked unless explicitly allowed.
- **Patch Field Security Policy (`blockedPatchPaths` / `allowedPatchPaths`):** Blocks security-sensitive or irreversible fields from tag-driven `patch` actions by default (e.g., `terminationProtectionEnabled`, disabling `backupEnabled` or `pitEnabled`, `mongoDBMajorVersion`, `encryptionAtRestProvider`, `paused` inside `patch`). Admins can explicitly override in `SCHEDULER_CONFIG`.
- **Spend Caps (`maxInstanceSize`, `maxDiskSizeGB`):** Configurable upper bounds (default: `maxInstanceSize: "M80"`, `maxDiskSizeGB: 2048`) to prevent financial DoS from misconfigured or malicious tags.
- **Secret Redaction & SSRF Prevention:** Redacts all auth headers/tokens/secrets from logs, audit records, previews, and webhooks. `WEBHOOK_URL` must be `https://`, stored strictly as an Atlas Secret, and can never be overridden by cluster tags.

---

## 4. Scope & Cluster Discovery
- Organization-wide discovery via Atlas Admin API v2 (`/api/atlas/v2/orgs/{orgId}/groups` → `/groups/{groupId}/clusters`) with pagination and `429` backoff.
- Configurable targeting filters:
  - `includedProjectIds` (allowlist; empty = all projects except excluded)
  - `excludedProjectIds` (denylist; auto-includes the `atlas-scheduler` state project)
  - `excludedClusterNames` (optional cluster denylist)

---

## 5. Hybrid Tag & Preset Specification
All tag keys and values strictly use Atlas-allowed characters (`A-Z`, `a-z`, `0-9`, space, `;`, `@`, `_`, `-`, `.`, `+`; max 50 tags/cluster; max 255 chars/key or value) so tags work identically across the **Atlas UI, Atlas CLI, Admin API, and Terraform**.

### 5.1 Cluster Control Tags
| Tag Key | Example Value | Purpose |
|---|---|---|
| `sched_enabled` | `true` / `false` | Optional kill-switch (defaults to `true` when any `sched_*` rule tag exists). |
| `sched_tz` | `America_New_York`, `Europe_London`, `Asia_Kolkata`, `UTC+05.30`, `UTC` | Cluster timezone (IANA zones use `_` instead of `/` with built-in pure-JS DST rules). Default: `UTC`. |
| `sched_dry_run` | `true` / `false` | Per-cluster dry-run override. |
| `sched_preset` | `weekday_dev` or `weekday_dev;weekend_backup` | Attaches named schedule profiles from Atlas Value `SCHEDULER_PRESETS`. |

### 5.2 Inline Rule Tags (`sched_<ruleName>`)
Format: `<action>@<when>`

- **Schedule (`<when>`):** (24h time uses `HH.MM`; parser also tolerates `HH:MM`)
  - **Daily:** `DAILY 22.00`
  - **Days of week:** `MON-FRI 08.00`, `SAT+SUN 00.00`, `MON+WED+FRI 06.30`
  - **Day of month:** `DOM 1 02.00`, `DOM 1+15 03.00`
  - **One-time:** `ONCE 2026-12-25 02.00` (optional trailing TZ, e.g., `ONCE 2026-12-25 02.00 UTC`)

- **Actions (`<action>`):**
  - **Pause / Resume:** `pause`, `resume`
  - **Scale Compute / Storage / Nodes / Auto-scaling:**
    - Explicit base (electable) tier: `scale M40`, `scale tier M40`
    - Relative base tier steps: `scale +1`, `scale +2`, `scale -1`, `scale -2`, `scale up 2`, `scale down 2` (steps within the cluster's dedicated `M10`–`M700` or `R40`–`R700` ladder, preserving `_NVME`, clamping at `M10`/`R40`, and enforcing `maxInstanceSize`)
    - Analytics-only tier scaling (without changing the base electable tier): `scale analytics_tier M40`, `scale analytics M40`, `scale analytics_tier +1`, `scale analytics_tier -2`, `scale analytics up 2`, `scale analytics down 1` (applies only to regions with active analytics nodes `nodeCount > 0`, and enforces bounds)
    - Dedicated Atlas Search node scaling (via `/search/deployment`): `scale search S30_HIGHCPU_NVME`, `scale search +1`, `scale search -1`, `scale search up 2`, `scale search down 1`, `scale search_nodes 4` (with automatic tier fallback on capacity/invalid tier errors)
    - Symmetric sharded clusters: scaling applies uniformly to every shard in `replicationSpecs` (asymmetric shard scaling is intentionally excluded in Phase 1 to preserve Atlas UI editability)
    - Storage & IOPS: `scale M30;disk 200;iops 3000`
    - Node counts: `scale M40;nodes 5;ro 2;analytics 1`
    - Compute auto-scaling: `scale M20;autoscale M10-M60` or `scale M10;autoscale off`
    - Optional region filter: `scale M40;region US_EAST_1`
  - **Control Tags for Snooze & Scale Bounds:**
    - `sched_snooze_until` = `YYYY-MM-DD HH.MM [TZ]` — temporarily pauses all scheduled mutations on that cluster until the specified time (plus org-wide `blackoutWindows: [{ start, end, reason }]` in `SCHEDULER_CONFIG`).
    - `sched_min_tier` / `sched_max_tier` and `sched_analytics_min_tier` / `sched_analytics_max_tier` — per-cluster min/max tier bounds; when omitted, automatically inherits the cluster's existing `autoScaling.compute` / `analyticsAutoScaling.compute` min/max bounds (still capped by org-wide `maxInstanceSize`).
  - **Arbitrary Cluster Parameters (dot-path `PATCH`, subject to security policy):**
    - `patch diskWarmingMode FULLY_WARMED`
  - **Named Patch Preset:** `preset <presetName>` (references a raw Atlas Admin API v2 `PATCH` JSON object in `SCHEDULER_PRESETS`).

---

## 6. Execution Engine & Safety Rules
- **Trigger Cadence:** Scheduled Trigger running every **15 minutes** (configurable: `5`, `10`, `15`, or `30` minutes via `SCHEDULER_CONFIG.windowMinutes`, kept in step with the trigger cron).
- **Bucketed Time-Window Evaluation & Bounded Catch-Up:** Evaluates discrete buckets (e.g., `[08:00, 08:15)`) plus a configurable lookback window (`SCHEDULER_CONFIG.catchUpWindowMinutes`, default `60`, set `0` to disable). Locks are keyed by each rule's scheduled bucket (`projectId:clusterName:ruleName:scheduledBucketKey`) and persisted immediately after each cluster succeeds. If a cycle partially fails (e.g., 3 of 5 clusters succeed and 2 fail via API error, unhandled exception, or timeout), the next cycle automatically retries **only** the failed/missed actions; already-succeeded actions are locked and never retried. Across different buckets in the catch-up window, a newer scheduled rule in the same category supersedes an older missed one.
- **Precedence:**
  1. `ONCE` rules override recurring rules in the same bucket.
  2. Inline cluster tags override `sched_preset` profile rules of the same action type.
  3. Non-conflicting parameter patches merge into one `PATCH`; `pause`/`resume` is never combined with other mutations in the same API call.
- **Atlas Guardrails:**
  - **No-op detection:** Skips `PATCH` if live cluster already matches desired state.
  - **State & tier checks:** Skips with warning if `stateName !== "IDLE"` or cluster is `M0`/`M2`/`M5`/Flex.
  - **Paused cluster check:** Warns/skips scaling/patching a paused cluster; handles Atlas's 60-minute post-resume pause cooldown gracefully.
  - **ReplicationSpecs Safe Deep-Merge:** Preserves `regionConfigs`, `providerName`, `regionName`, `priority`, and `zoneName`.
  - **Automatic Tier Fallback (Relative & Explicit Scale):**
    - **Scale Up:** If the target tier fails due to capacity (`OUT_OF_CAPACITY`) or invalid/unavailable tier in the region, automatically retries the next higher tier on the ladder until `PATCH` succeeds, stopping if the next tier would exceed `maxInstanceSize`.
    - **Scale Down (Capacity Error):** Never scales lower than requested; instead steps back up 1 tier at a time toward the starting tier (e.g., 3 tiers down → 2 tiers down → 1 tier down) to preserve partial cost savings, stopping before returning to the starting tier.
    - **Scale Down (Invalid Regional Tier):** If the target tier is not available in the region (e.g., `M100`), automatically skips down to the next valid lower tier (e.g., `M80`).
    - All fallback attempts are recorded in `executions.fallbackAttempts`.
  - **Auto-Cleanup of Expired `ONCE` Tags:** On by default (`autoCleanupOneTimeTags: true`). Removes only expired `sched_*` one-time rule tags that have aged past `catchUpWindowMinutes`, and only while the cluster is `IDLE` and the run is not a dry run. Set it to `false` when Terraform or another IaC tool owns cluster tags, or the next apply will put the removed tags back.
  - **Multi-Channel Notifications & Daily 9 AM 24h Digest:** Supports Slack, Google Chat (Google Space), Microsoft Teams, Discord, and generic HTTPS webhooks (`WEBHOOK_URL` secret + `SCHEDULER_CONFIG.webhookChannel`). Sends a daily digest at `dailyDigestHour` (default `9:00`) in `SCHEDULER_CONFIG.defaultTimezone` listing all scheduled events for the next 24 hours (idempotent via daily lock). Installer prompts for default timezone and notification channel (with Skip option).
  - **Fault Isolation:** Errors on one cluster are logged/audited without stopping other clusters.

---

## 7. State & Audit Database Schema (`atlas_scheduler` on Linked M0)
With retention pruned by every run (`pruneExpired`) to stay well within M0's 512 MB cap:
- **`runs`** (retention: 90 days): Trigger run summaries (`runId`, `startedAt`, `finishedAt`, `windowStart`, `windowEnd`, `dryRun`, counts).
- **`executions`** (retention: 90 days): Per-cluster action audit records (`runId`, `timestamp`, `projectId`, `projectName`, `clusterName`, `ruleName`, `source`, `scheduleType`, `actionSummary`, `patchPayload`, `previousState`, `status`, `errorMessage`, `durationMs`).
- **`locks`** (retention: 7 days; `_id` is the lock key, so its built-in index enforces uniqueness): Idempotency keys `(projectId, clusterName, ruleKey, scheduledBucket)`.

---

## 8. Modular Atlas Functions (5 Functions)
1. **`runScheduler(options)`** — Main Scheduled Trigger orchestrator (also manually runnable with `{ dryRun: true }`). Delegates per-cluster work to `evaluateAndApplyCluster` and alerts/digests to `sendNotifications` via `context.functions.execute(...)`.
2. **`evaluateAndApplyCluster(args)`** — Per-cluster worker handling tag parsing, snooze/blackouts, ONCE tag cleanup, policy guardrails, and cluster/search `PATCH`es with tier fallback. Reads Atlas credentials directly from `context.values`.
3. **`sendNotifications(args)`** — Notification worker for run alerts and the daily 9 AM 24-hour digest across Slack, Google Chat (Google Space), Microsoft Teams, Discord, and generic HTTPS webhooks. Reads `WEBHOOK_URL` directly from `context.values`.
4. **`previewUpcomingEvents(options)`** — Runnable directly in the Atlas UI Function Console or CLI:
   - Options: `days` (default `7`, max `90`), `projectIds`, `clusterNames`, `outputTimezone` (default `SCHEDULER_CONFIG.defaultTimezone` or `"UTC"`), `includeDiff` (default `true`).
   - Returns: `summary`, chronologically sorted `events` (UTC + local timestamp, project, cluster, rule source, schedule type, action summary, before/after diff, `isCurrentlyNoOp`, event warnings), and org-wide `warnings`.
5. **`getAuditHistory(options)`** — Queries recent `runs` and `executions` from the M0 state cluster (filtered by `days`, `projectId`, `clusterName`, `status`).

Every function emits structured `start`/`done`/`error` logs through `redactSecrets` so no API keys, OAuth tokens, or webhook URLs are exposed in logs or the `atlas_scheduler` database. Each bundle stays under App Services' 100,000-character function source limit.

---

## 9. Notifications, Installer & Repository Deliverables
- **Multi-Channel Webhook Alerts & Daily 9 AM Digest:** `WEBHOOK_URL` secret + `webhookMode` (`"errors_only"` | `"actions_and_errors"` | `"all"` | `"off"`) + `webhookChannel` (`"auto"` | `"slack"` | `"google_chat"` | `"teams"` | `"discord"` | `"generic"`), supporting run summaries with highlights and a daily 9 AM (in `defaultTimezone`) 24-hour upcoming-events digest.
- **Automated Installer (`scripts/install.mjs`):**
  - Interactive & env-var modes.
  - Lets users pick **only Atlas App Services–supported Cloud Providers & Regions** (dynamically fetched via `/provider_regions` + curated fallback).
  - Auto-provisions `atlas-scheduler` project + M0 `scheduler-state` cluster in matching provider/region (or links existing cluster).
  - Deploys Functions, Values, Secrets, and Scheduled Trigger.
  - Displays the **exact Outbound IP Access List** for the chosen provider/region + official MongoDB IP list reference URL, with optional automatic addition to the runtime Service Account's IP Access List.
- **Manual Atlas UI Guide & Complete `README.md`:** Least-privilege RBAC guide, IP Access List instructions, Terraform `ignore_changes` guidance, Tag & Preset Cookbook, and `previewUpcomingEvents` / `getAuditHistory` examples.
- **Automated Local Test Suite (Node.js):** Comprehensive unit & mocked integration tests.

---

## 10. Test-Driven Development (TDD) & Quality Assurance
- **Strict TDD Workflow (Red → Green → Refactor):** Every core module (tag parser, pure-JS timezone/DST engine, schedule evaluator, conflict resolver, `replicationSpecs` deep-merge, security policy/redactor, Atlas API v2 client, M0 state store, preview generator, and installer/upgrader) is developed by writing failing tests first, implementing minimal passing code, and refactoring.
- **Zero-Friction Test Runner:** Uses Node.js built-in `node:test` and `node:assert/strict` (Node 20+) so anyone can run `npm test` with zero external test framework dependencies.
- **Coverage:** Unit tests for every pure module plus mocked integration tests for full `runScheduler`, `previewUpcomingEvents`, `getAuditHistory`, `install`, and `upgrade` flows.
- **CI Pipeline:** GitHub Actions workflow (`.github/workflows/ci.yml`) runs the full test suite on every push and pull request.

---

## 11. In-Place Upgrade & Versioning Strategy (`v1` → `v2+`)
Customers must be able to upgrade cleanly without recreating their project, state cluster, secrets, or custom configuration.

### 11.1 Upgrade Mechanism (`scripts/upgrade.mjs` / `npm run upgrade`)
1. **Discovery & Version Check:** Reads the installed version from the stamped `SCHEDULER_BUNDLE_VERSION` in the deployed `runScheduler` source (`GET .../functions/{id}` returns `source`) and compares it against the repo's `package.json` version. The Values API does not return stored content, so `SCHEDULER_VERSION` is informational only.
2. **Dry-Run Preview (`--dry-run`):** Shows the exact version jump and which Atlas Functions will be created/updated, before touching Atlas.
3. **Atomic App Services Draft Deployment:**
   - Opens a deployment draft (`POST .../apps/{appId}/drafts`); on any failure the draft is discarded (`DELETE .../drafts/{draftId}`), so no half-applied state is left behind.
   - Updates **only** Atlas Function source code (and adds new functions if introduced) via `PUT .../functions/{id}`.
   - Reads existing `SCHEDULER_CONFIG` keys and Secrets, prompts only for newly introduced settings missing from previous installs (such as `defaultTimezone` or `WEBHOOK_URL`), and merges new keys non-destructively so customer-set keys always win.
   - **Never overwrites** existing Atlas Secrets (`ATLAS_CLIENT_ID`, `ATLAS_CLIENT_SECRET`, `ATLAS_PUBLIC_KEY`, `ATLAS_PRIVATE_KEY`, `WEBHOOK_URL`), existing `SCHEDULER_CONFIG` keys, `SCHEDULER_PRESETS`, the linked M0 state cluster, or existing Scheduled Trigger cadence/state. The one exception is `clientSecretExpiresAt`, which the upgrade refreshes from the runtime secret Atlas reports as most recently used. That is a timestamp, not a secret, and the secret itself is not rotated.
   - Deploys the draft atomically (`POST .../drafts/{draftId}/deployment`) and updates `SCHEDULER_VERSION`.
4. **State Compatibility:** Upgrades never drop or modify existing audit documents (`runs`, `executions`, `locks`). The scheduler creates no indexes, because App Services Functions cannot; lock uniqueness comes from `_id` and retention from `pruneExpired()`.
5. **Backward-Compatible Tag Grammar:** New versions remain backward-compatible with v1 cluster tags (emitting deprecation warnings in `previewUpcomingEvents` if any syntax is ever superseded).
6. **Rollback Path:** Customers can roll back either via **Atlas Triggers Deployment History** or by checking out the previous git tag (`git checkout v1.x.x`) and running `npm run upgrade`.

