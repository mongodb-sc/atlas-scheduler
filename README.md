> **Disclaimer: this repository is untested.** It has not been installed or run against a live MongoDB Atlas organization. Unit tests cover the scheduling logic and the installer's planning, but the live App Services and Atlas Admin API calls are unverified. Expect the first install to fail, and treat every result as unconfirmed until you check it in the Atlas UI.

# Atlas Scheduler

A 100% serverless, tag-driven **MongoDB Atlas cluster scheduler** running exclusively on **MongoDB Atlas Triggers & Functions**. Automatically **pause/resume**, **scale up/down**, and **modify cluster parameters** on repeatable or one-time schedules across your Atlas organization — with an auto-provisioned **M0 audit cluster**, **7-day upcoming event previews**, and **safe in-place upgrades**.

---

## Features

- **Zero External Infrastructure:** Runs entirely on Atlas Scheduled Triggers & Functions.
- **Pause, Resume, Scale & Arbitrary `PATCH`:** Supports tier scaling (`M10` ↔ `M80`), disk/IOPS, electable/RO/analytics nodes, auto-scaling bounds, and safe dot-path cluster parameters.
- **Repeatable & One-Time Schedules:** `DAILY`, day-of-week (`MON-FRI`, `SAT+SUN`), day-of-month (`DOM 1+15`), and `ONCE YYYY-MM-DD HH.MM` with a pure-JS DST-aware timezone engine.
- **7-Day Upcoming Events Preview:** Run `previewUpcomingEvents()` directly from the Atlas UI Function Console to inspect upcoming events, diffs, and warnings.
- **M0 Audit & Idempotency State:** Auto-provisions a free M0 cluster in a dedicated `atlas-scheduler` project to store `runs`, `executions`, and `locks` (with 90-day retention enforced by each run).
- **Enterprise Security Guardrails:** Starts in `dryRun: true`, enforces `protectedTags` (e.g., `environment: production`), blocks destructive `patch` fields by default, and enforces `maxInstanceSize` / `maxDiskSizeGB` spend caps.
- **Multi-Channel Notifications & Daily 9 AM Digest:** Supports Slack, Google Chat (Google Space), Microsoft Teams, Discord, and generic HTTPS webhooks, plus a daily 9 AM (in `defaultTimezone`) summary of all events scheduled for the next 24 hours.

---

## Prerequisites & Least-Privilege RBAC

We enforce **2-Credential Separation** so high-privilege keys are never stored inside Atlas Secrets:

1. **Install-Time Credential (Local Only — Never Stored in Atlas):**
   - A Programmatic API Key with `Organization Owner`. Creating the runtime Service Account and its API access list requires Organization Owner. This key is used only during install and is never stored in Atlas Secrets.
2. **Runtime Credential (Stored in Atlas Secrets):**
   - **Recommended:** An **OAuth2 Service Account** granted **only** `Organization Read Only` + `Project Cluster Manager` on the projects you want scheduled.
   - **Legacy Alternative:** A Programmatic API Key (HTTP Digest) with the same least-privilege roles.

---

> **Manual live test plan:** See [`docs/MANUAL_TEST_PLAN.md`](docs/MANUAL_TEST_PLAN.md) for the full live-Atlas checklist and its running status. Update it as tests are run.

## Quick Start (Automated Installation)

```bash
git clone https://github.com/mongodb-sc/atlas-scheduler.git
cd atlas-scheduler
npm test
npm run build
npm run install:atlas
```

The installer will:

1. Ask for your Cloud Provider (`AWS`, `AZURE`, or `GCP`) and show **only regions supported by both Atlas App Services and Atlas Free (M0)** (with an optional toggle for non-M0 regions offering nearest-M0 fallback or linking an existing cluster in the state project).
2. Create (or reuse) the `atlas-scheduler` project + M0 `scheduler-state` cluster.
3. Deploy the 5 modular Atlas Functions (`runScheduler`, `evaluateAndApplyCluster`, `sendNotifications`, `previewUpcomingEvents`, `getAuditHistory`), Values, Secrets, and the 15-minute Scheduled Trigger (starting safely in `dryRun: true`). Missed or failed actions are automatically retried within `catchUpWindowMinutes` (default `60` minutes; already-succeeded actions are locked per cluster and never retried). Expired `sched_*` one-time tags are removed automatically (`autoCleanupOneTimeTags: true`) once past the catch-up window.
4. Bulk-add the region's Atlas Functions outbound IPs to the runtime Service Account's API access list, and print them plus the official MongoDB documentation link ([Function Security Outbound IP Access](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/functions/security)). If the add fails, the installer exits non-zero and prints a `curl` command to add them yourself.

> **Important (IP Access List):** Atlas enables *"Require IP Access List for the Atlas Administration API"* by default. Never disable this setting or use `0.0.0.0/0` — add only the Atlas Functions outbound IPs shown during installation to your runtime Service Account's API Access List.

> **Important (New Projects):** During installation, you can automatically grant the runtime Service Account (`atlas-scheduler-runtime`) the **Project Cluster Manager** role on all existing projects (with an optional exclusion filter). **Atlas Scheduler will not manage clusters in newly created projects** until you grant `atlas-scheduler-runtime` the **Project Cluster Manager** role on those new projects (or re-run `npm run install:atlas`).

### Manual Atlas UI Installation

If you prefer manual setup:

1. Create a dedicated project (`atlas-scheduler`) and an M0 cluster (`scheduler-state`).
2. Under **Triggers → Linked Data Sources**, link `scheduler-state` as `mongodb-atlas`.
3. Under **Values & Secrets**, create Secrets for `ATLAS_CLIENT_ID` & `ATLAS_CLIENT_SECRET` (or `ATLAS_PUBLIC_KEY` & `ATLAS_PRIVATE_KEY`), plus Values `ATLAS_ORG_ID`, `SCHEDULER_CONFIG`, `SCHEDULER_PRESETS`, and `SCHEDULER_VERSION`.
4. Copy-paste the 5 built files from `atlas-app/functions/` (`runScheduler.js`, `evaluateAndApplyCluster.js`, `sendNotifications.js`, `previewUpcomingEvents.js`, `getAuditHistory.js`) into **Triggers → Functions**.
5. Create a Scheduled Trigger (`*/15 * * * *`) pointing to `runScheduler`. Keep this cron in step with `SCHEDULER_CONFIG.windowMinutes` (default `15`).

---

## Tag Syntax & Cookbook

All tags strictly use Atlas-allowed characters (`A-Z`, `a-z`, `0-9`, space, `;`, `@`, `_`, `-`, `.`, `+`).

### Control Tags

| Tag Key | Example Value | Description |
|---|---|---|
| `sched_tz` | `America_New_York`, `Asia_Kolkata`, `UTC+05.30` | Cluster schedule timezone (default: `UTC`) |
| `sched_enabled` | `true` / `false` | Kill switch for scheduling on this cluster |
| `sched_dry_run` | `true` / `false` | Per-cluster dry-run override |
| `sched_preset` | `weekday_dev` | Attach named profile(s) from `SCHEDULER_PRESETS` |
| `sched_snooze_until` | `2026-12-26 00.00` | Temporarily pause all scheduled actions on this cluster until the given date/time |
| `sched_min_tier` / `sched_max_tier` | `M20` / `M60` | Per-cluster min/max base tier bounds (falls back to cluster auto-scaling bounds if omitted) |
| `sched_analytics_min_tier` / `sched_analytics_max_tier` | `M10` / `M40` | Per-cluster min/max analytics tier bounds (falls back to analytics auto-scaling bounds if omitted) |

### Rule Tags (`sched_<ruleName>` = `<action>@<when>`)

| Use Case | Tag Key | Tag Value |
|---|---|---|
| Pause weekdays at 8 PM | `sched_night_off` | `pause@MON-FRI 20.00` |
| Resume weekdays at 7:30 AM | `sched_morning_on` | `resume@MON-FRI 07.30` |
| Scale up for business hours | `sched_peak_up` | `scale M40;autoscale M20-M60@MON-FRI 08.30` |
| Scale down after hours | `sched_peak_down` | `scale M10;autoscale off@MON-FRI 18.00` |
| Scale up by relative tier steps | `sched_step_up` | `scale +2@MON-FRI 08.30` *(or `@scale up 2`)* |
| Scale down by relative tier steps | `sched_step_down` | `scale -2@MON-FRI 18.00` *(or `@scale down 2`)* |
| Scale analytics tier only (absolute) | `sched_an_peak` | `scale analytics_tier M40@MON-FRI 07.00` |
| Scale analytics tier only (relative) | `sched_an_off` | `scale analytics_tier -1@MON-FRI 19.00` *(or `analytics -1`)* |
| Scale dedicated Atlas Search nodes | `sched_search_up` | `scale search +1;search_nodes 4@MON-FRI 08.00` *(or `search S30_HIGHCPU_NVME`)* |
| One-time launch boost | `sched_launch` | `scale M60;disk 500@ONCE 2026-12-25 06.00 UTC` |
| Apply named JSON preset | `sched_custom` | `preset weekday_scale@SAT 03.00` |

> **Sharded clusters:** Symmetric sharded clusters (`SHARDED`) are supported automatically — scaling applies uniformly across all shards. Asymmetric shard scaling is intentionally excluded in Phase 1 so clusters remain editable in the Atlas UI.
>
> **Onboarding new projects later:** Run `npm run grant:projects` to grant the existing `atlas-scheduler-runtime` Service Account `Project Cluster Manager` on newly created Atlas projects without re-running the installer or rotating secrets.

> **Client secret lifetime:** Atlas service-account secrets expire. The installer requests 8760 hours (365 days), which is the Atlas maximum. An organization setting, `maxServiceAccountSecretValidityInHours`, can cap that lower (8–8760). While the stored secret is within 30 days of expiry, the scheduler sends one reminder per day on the configured webhook. Re-run `npm run install:atlas` before it expires. That reuses the service account and stores a new secret. `npm run upgrade` does not rotate it.

### Automatic Tier Fallback (Capacity & Regional Availability)

For both **relative** (`+N`/`-N`, `up`/`down`) and **explicit** (`M60`, `analytics_tier M60`) scale tags:
- **Scale Up:** If the target tier fails due to capacity (`OUT_OF_CAPACITY`) or is unavailable in the cluster's region, the scheduler automatically retries the **next higher tier** on the ladder until the `PATCH` succeeds (always respecting `SCHEDULER_CONFIG.maxInstanceSize`).
- **Scale Down (Capacity Error):** Never scales lower than requested; instead steps **back up 1 tier at a time** toward the starting tier (e.g., `M80 → M40 → M50 → M60`) so the cluster still scales down partially for cost savings, stopping before returning to the original tier.
- **Scale Down (Invalid Regional Tier):** If a tier does not exist in that region (e.g., `M100`), automatically skips down to the **next valid lower tier** (e.g., `M80`).
- All fallback attempts are logged in `executions.fallbackAttempts` in the M0 audit database.

---

## Previewing Upcoming Events & Audit History

Open **Atlas UI → Triggers → Functions**, select the function, and run it in the Console:

```javascript
// Preview all scheduled events across the org for the next 7 days
exports({ days: 7, outputTimezone: "America_New_York" })

// Filter to a specific project or cluster
exports({ days: 14, projectIds: ["<projectId>"], clusterNames: ["api-staging"] })
```

To inspect past executions from the M0 state cluster, run `getAuditHistory`:

```javascript
exports({ days: 7, status: "applied" })
```

---

## Upgrading (`v1` → `v2+`) & Rollback

Upgrades are **non-destructive** and never overwrite your existing Secrets, `SCHEDULER_CONFIG` keys, `SCHEDULER_PRESETS`, Trigger cadence, or M0 audit data. When a new version introduces settings that were not configured in an earlier install/upgrade (such as `defaultTimezone` or `WEBHOOK_URL`), `npm run upgrade` prompts only for those missing values and merges them cleanly:

```bash
git pull origin main
npm test
npm run build
npm run upgrade -- --dry-run   # preview version jump, functions, and new config keys
npm run upgrade                # atomic App Services draft deployment
```

**Rollback:** Use Atlas Triggers **Deployment History** in the Atlas UI, or run `git checkout v1.x.x && npm run build && npm run upgrade`.

---

## Acknowledgements

This project is inspired by [wbleonard/atlas-cluster-automation-v2](https://github.com/wbleonard/atlas-cluster-automation-v2) (MIT License), which demonstrated using Atlas cluster tags with a serverless automation to manage cluster pause schedules. Atlas Scheduler extends that idea with scale, arbitrary parameter, one-time, and preview capabilities, along with an automated installer and in-place upgrades.

---

## Terraform / IaC Note

If you manage Atlas clusters with Terraform (`mongodbatlas_advanced_cluster`), add `lifecycle { ignore_changes = [paused, replication_specs, tags] }` on scheduled clusters. Without `tags`, the next apply puts back the expired `sched_*` one-time tags the scheduler removed. Set `autoCleanupOneTimeTags: false` instead if Terraform should keep owning those tags.
