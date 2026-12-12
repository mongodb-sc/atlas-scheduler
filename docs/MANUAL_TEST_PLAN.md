# Atlas Scheduler — Full Manual Live Test Plan (100% Feature Coverage)

This is the living end-to-end manual test plan for validating **every feature** of Atlas Scheduler against a real MongoDB Atlas organization, starting from a clean slate.

**Status legend:** `Not started` · `In progress` · `Pass` · `Partial Pass` · `Fail` · `Blocked` · `N/A` · `Untested`

**Re-run rule:** when a fix or enhancement changes behavior a test depends on, every affected test is set to `Untested` until it is re-run. Its last result stays in the Results Log.

**Test environment:** Cloud `AWS`, Region `ap-south-1` (`aws-ap-south-1` / `AP_SOUTH_1`), Timezone `Asia_Kolkata`, Notification channel `Google Workspace (Google Chat)` only (Slack, Teams, Discord, and generic webhooks are out of scope for this run and will be marked untested).

---

## Overall Progress

| Metric | Count |
|---|---|
| Total test cases | 43 |
| Passed | 27 |
| Partial Pass | 6 (`T10`, `T14`, `T20`, `T30`, `T31`, `T34`) |
| Failed | 0 |
| In progress | 0 |
| Untested | 0 |
| Blocked / N/A | 0 |
| Not started | 10 |
| **Coverage** | **27 / 43 passed (63%), 6 partial (77% exercised)** |

---

## Master Checklist

**Priority legend:** `P0` = Must-pass core (install, discovery, dry-run, redaction) · `P1` = Live mutations, security guardrails, cleanup, upgrade · `P2` = Grammar, control tags, notifications, digest, auto-scaling · `P3` = Optional / edge / rollback / teardown

| ID | Priority | Phase | Test Case | Status | Version | Tested tags | Evidence / Notes |
|---|---|---|---|---|---|---|---|
| `T01` | P0 | 0 — Clean Slate | Remove previous `atlas-scheduler` project, M0, and old runtime Service Accounts / keys | Pass | — | — | Deleted M0 `scheduler-state`, old `atlas-scheduler-runtime` SA, and `atlas-scheduler` project (HTTP 202). Project no longer listed |
| `T02` | P0 | 0 — Clean Slate | Create IP-restricted Org Owner key + `scheduler-e2e-test` project with M10 `test-m10` | Pass | — | — | Project `scheduler-e2e-test` (`6b1bdad228fdc80003e44e1f`), `test-m10` M10 AWS `AP_SOUTH_1` reached `IDLE`. Org `apiAccessListRequired` on. Key `ajay-local-api-key` (IP-restricted) |
| `T03` | P0 | 0 — Clean Slate | Local pre-flight: `npm test` (all pass) & `npm run build` (all 5 bundles < 100k chars) | Pass | 1.0.7 | — | Re-run on pushed `3b012ac`: 100/100 unit tests, all 5 bundles built (max 91,129 chars) |
| `T04` | P0 | 1 — Install | Run `npm run install:atlas` (M0-filtered region, OAuth2 `[1]`, timezone, webhook, outbound IPs) | Pass | 1.0.7 | — | Fresh install after restart (user ran it). Project `atlas-scheduler` (`6b1be2a728fdc80003fad9b7`), M0 `scheduler-state` IDLE, Triggers app `6b1be2db95790ed3a60d04a5` (IN-MB, aws-ap-south-1) |
| `T05` | P0 | 1 — Install | Verify Atlas resources: project, M0 `scheduler-state`, 5 functions, Values, Secrets, `*/15` trigger | Pass | 1.0.7, 1.0.9 | — | Verified via App Services API: 5 functions; `runScheduler` bundle stamp 1.0.7 with 91,129 chars; values incl. `SCHEDULER_CONFIG` (dryRun true, windowMinutes 15, Asia_Kolkata, digest 9, cleanup on, google_chat) and `SCHEDULER_PRESETS`/`SCHEDULER_VERSION`; secrets `ATLAS_CLIENT_ID`, `ATLAS_CLIENT_SECRET`, `WEBHOOK_URL`; trigger `atlasTagSchedulerTrigger` `*/15 * * * *` enabled Re-verified on 1.0.9 (2026-12-11 18:20 IST): all 5 functions stamp `1.0.9`, source lengths match local build (`runScheduler` 91,574; `evaluateAndApplyCluster` 87,673; `sendNotifications` 20,370; `previewUpcomingEvents` 87,401; `getAuditHistory` 17,167). Values, secret names, and `*/15` trigger unchanged after upgrade |
| `T06` | P0 | 1 — Install | Least-privilege RBAC: grant `Project Cluster Manager` on `scheduler-e2e-test` only | Pass | 1.0.7 | — | SA `atlas-scheduler-runtime`: `ORG_READ_ONLY` org-wide, `GROUP_CLUSTER_MANAGER` only on `scheduler-e2e-test`. Zero SAs on the 6 excluded projects |
| `T07` | P0 | 1 — Install | Org discovery & scope filters (`previewUpcomingEvents` lists `test-m10`, excludes `atlas-scheduler`, no 403) | Pass | 1.0.7 | — | `previewUpcomingEvents({days:7})` run in Atlas UI: `clustersScanned` 3 (= DemoEnv Cluster0, Prithvi Demo Cluster0 M0, `test-m10`). `scheduler-state` excluded. 0 events, 0 warnings (no `sched_*` tags yet). 4.3s |
| `T08` | P0 | 1 — Install | Secret redaction: zero API keys, OAuth tokens, or webhook URLs in logs or M0 docs | Pass | 1.0.9 | — | Preview logs: fn/event/data only. Live `runScheduler` log for 18:15 IST run (`run_1796993100032_1477`, version 1.0.9): no keys, tokens, or URLs; only IDs, counts, and version. All function logs go through `safeLog` → `redactSecrets` (unit-tested for webhook URLs, bearer tokens, and key fields). M0 docs scan on 1.0.9 state: 0 secret-value matches; 0 webhook URLs, 0 `mongodb://` URIs, 0 key/token parameters |
| `T09` | P0 | 2 — Dry Run | Global `dryRun: true`: preview diff + `runScheduler` writes `dry_run` audit, cluster untouched | Pass | 1.0.7 | `sched_tz = Asia_Kolkata`; `sched_test_scale = ONCE 2026-12-11 17.31@scale M20` | Run `run_1796990400539_6717` at bucket `2026-12-11T12:00` (17:30 IST): `dry_run` execution for `test-m10`/`test_scale`, `source: tag:sched_test_scale`, diff M10 → M20. `test-m10` still M10 and not paused. Preview pre-check (step 1) was skipped because the window had passed by the time the tag was in place; the audit diff covers it. Post-run preview shows 0 events, as expected for a past ONCE rule |
| `T10` | P1 | 2 — Dry Run | Per-cluster `sched_dry_run` (`true`/`false`) & `sched_enabled = false` kill-switch | Partial Pass | 1.0.8 | `sched_tz = Asia_Kolkata`; `sched_test_daily = DAILY 23.00@scale M20`; `sched_enabled = false` | `DAILY 23.00@scale M20` showed in preview; setting `sched_enabled = false` dropped `upcomingEventsCount` to 0; tag removed. Per-cluster `sched_dry_run` override deferred to live phase |
| `T11` | P1 | 2 — Dry Run | `getAuditHistory` filters (`days`, `projectId`, `clusterName`, `status`) & M0 retention/locks | Pass | 1.0.9 | — | `getAuditHistory({ days: 1, clusterName: "test-m10", status: "dry_run" })` returned only the matching `dry_run` execution. 1.0.9 deployed (draft `6b1beecf95790ed3a60d502f`): dropped unsupported `createIndex`, locks use `_id = lockKey`, retention enforced in code via `pruneExpired`. Manual indexes removed so state matches a fresh install |
| `T12` | P1 | 2 — Dry Run | Pure-JS Timezone & DST (`Asia_Kolkata`, `America_New_York`, `UTC+05.30`, `outputTimezone`) | Pass | 1.0.8 | `sched_tz = America_New_York` | `sched_tz = America_New_York` on `test-m10` gave `2026-12-12T04:00:00Z` (09:30 IST default; `2026-12-11T23:00:00-05:00` with `outputTimezone: "America_New_York"`). Restored `Asia_Kolkata`. DST covered by unit tests only |
| `T13` | P2 | 3 — Grammar | All schedule types (`DAILY`, `MON-FRI`, `SAT+SUN`, `DOM`, `ONCE` + trailing TZ) in preview | Pass | 1.0.10 | `DAILY 23.00`; `MON-FRI 08.00`; `SAT+SUN 10.00`; `DOM 1 06.30`; `ONCE 2026-12-20 09.00` | Live `previewUpcomingEvents({ days: 30 })` on 1.0.10 (`<action>@<schedule>` syntax): 62 events, 0 warnings — `DAILY` 23:00 IST, `MON-FRI` 08:00 IST, `SAT+SUN` 10:00 IST (`isCurrentlyNoOp: true`), `DOM 1` 2027-01-01 06:30 IST, `ONCE` 2026-12-20 09:00 IST. Temporary `sched_t13_*` tags removed |
| `T14` | P2 | 3 — Grammar | Precedence: `ONCE` overrides recurring; inline tag overrides `sched_preset` | Partial Pass | 1.0.10 | `sched_preset = weekday_scale`; `sched_override_once = scale M40@ONCE 2026-12-14 08.00` | Preview showed both `preset:weekday_scale` (`peak_up` M30) and `tag:sched_override_once` (`ONCE` M40) at Mon Dec 14 08:00 IST. Execution-time `resolveConflicts` precedence is covered by unit tests; live same-bucket override not yet run |
| `T15` | P2 | 3 — Grammar | Named profile presets (`sched_preset` referencing `SCHEDULER_PRESETS`) | Pass | 1.0.10 | `sched_preset = weekday_scale` | `sched_preset = weekday_scale` on `test-m10`: `previewUpcomingEvents({ days: 4 })` expanded `off_hours_down` (19:00 IST, `scale -2` → M10 no-op) and `peak_up` (08:00 IST, `scale +2` → M30) with 0 warnings. Tag removed |
| `T16` | P2 | 3 — Grammar | `sched_snooze_until` temporarily pauses scheduled mutations on a cluster | Pass | 1.0.10 | `sched_snooze_until = 2026-12-13 00.00` | `sched_snooze_until = 2026-12-13 00.00` (Asia_Kolkata) on `test-m10`: `previewUpcomingEvents({ days: 2 })` flagged both Dec 11 and Dec 12 23:00 IST events with `"Cluster snoozed until 2026-12-12T18:30:00.000Z"`. Tag removed |
| `T17` | P2 | 3 — Grammar | Org-wide `blackoutWindows` in `SCHEDULER_CONFIG` suppresses mutations during window | Pass | 1.0.13 | `sched_t17_blackout = scale M20@ONCE 2026-12-11 20.20`; `SCHEDULER_CONFIG.blackoutWindows = [{ start: 2026-12-11T14:40:00Z, end: 2026-12-11T15:00:00Z, reason: "T17 blackout test" }]` | Run `run_1797000300019_4069` (2026-12-11 20:15 IST, deployment `6b1c0a94c794064ae653bd84`): `t17_blackout` on `test-m10` recorded `status: skipped`, `errorMessage: "Active blackout window: T17 blackout test"`, `actionsApplied: 0`. Blackout window and tag then removed (deployment `6b1c0cb3b83439a02c7de8f4`) |
| `T18` | P1 | 4 — Scaling | Live explicit scale up (`M10` → `M20`) & idempotency lock (2nd run in same bucket = 0 actions) | Pass | 1.0.13 | `sched_p1_scale_up = scale M20@ONCE 2026-12-11 20.50` | Run `run_1797002100006_1667` (2026-12-11 20:45 IST, `dryRun: false`): `p1_scale_up` `applied`, action `Scale cluster to M20`, `test-m10` M10 → M20. Next scheduled run `run_1797003000580_93` (21:00 IST, still inside the catch-up window): `actionsApplied: 0`, no execution recorded for the rule, lock `6b1bdad228fdc80003e44e1f:test-m10:p1_scale_up:2026-12-11T15:15` present. Note: the 15-minute trigger can't run twice in one bucket, so the second check was the next catch-up run, not a same-bucket rerun |
| `T19` | P1 | 4 — Scaling | Live relative scale (`scale +1` / `scale -1` / `scale down 1`) & scale back to `M10` | Pass | 1.0.13 | `sched_p1_rel_down = scale down 1@ONCE 2026-12-11 21.35` | Run `run_1797004800560_1061` (2026-12-11 21:30 IST): `p1_rel_down` `applied`, action `Scale cluster to M10`. `test-m10` M20 → M10, IDLE |
| `T20` | P1 | 4 — Scaling | Per-cluster scale bounds (`sched_min_tier`, `sched_max_tier`) & no-op detection (already at tier) | Partial Pass | 1.0.13 | `sched_min_tier = M10`; `sched_max_tier = M20`; `sched_t20_clamp = scale M30@ONCE 2026-12-11 22.05`; `sched_t20_noop_at_m20 = scale M20@ONCE 2026-12-11 22.50` | Max bound: run `run_1797006600004_5497` (22:00 IST) `t20_clamp` `skipped`, `Blocked by security policy: Target instanceSize "M30" exceeds max bound "M20"`, no PATCH. No-op: run `run_1797009300012_4356` (22:45 IST) `t20_noop_at_m20` `skipped`, `No-op: cluster already in desired state`, cluster IDLE at M20. Min bound not exercised. An earlier no-op rule (`scale M20` at 22:20 IST, `t20_noop`) ran while the cluster was at M10, so it applied M10 → M20 and is not a valid no-op result |
| `T21` | P2 | 4 — Scaling | Compute auto-scaling (`autoscale M10-M30`, `autoscale off`), `disk`, `nodes`, `region` filter | Pass | 1.0.13, 1.0.16 | `sched_t21_autoscale_on = scale M10;autoscale M10-M30@ONCE 2026-12-11 23.05`; `sched_t21_autoscale_off = scale M10;autoscale off@ONCE 2026-12-12 00.05` | Autoscale on: run `run_1797010200002_9467` (2026-12-11 23:00 IST, 1.0.13) `applied`, `test-m10` autoscale M10-M30. Autoscale off: run `run_1797013800028_3088` (2026-12-12 00:00 IST, 1.0.16) `applied`, `errorCount: 0`, `test-m10` `autoScaling.compute.enabled: false`, `scaleDownEnabled: false`. Preview only (in-memory tags, not applied): `disk 20` → `diskSizeGB` 20; `nodes 5` → electable 3 → 5; `region AP_SOUTH_1` applies to the AP_SOUTH_1 config; `region US_EAST_1` is a no-op |
| `T22` | P3 | 4 — Scaling | Analytics-only tier scaling (`scale analytics M20` / `scale analytics +1` or 0-node skip) | Pass | 1.0.17 | `sched_t22_analytics = scale analytics M20@ONCE 2026-12-12 01.05` | Added 1 `M10` analytics node in `AP_SOUTH_1` on `test-m10`. Run `run_1797017400003_7303` (2026-12-12 01:00 IST, 1.0.17) `applied` `Scale analytics tier to M20`; `test-m10` analytics scaled `M10` → `M20` while electable stayed `M10` |
| `T23` | P3 | 4 — Scaling | Dedicated Atlas Search node scaling (`scale search +1` / `scale search_nodes`) | Pass | 1.0.17 | `sched_t23_search = scale search +1@ONCE 2026-12-12 00.50` | Added 2 `S20_HIGHCPU_NVME` dedicated Search nodes on `test-m10`. Run `run_1797016500005_7708` (2026-12-12 00:45 IST, 1.0.17) `applied` `Scale search tier to S30_HIGHCPU_NVME`; Search deployment reached `IDLE` at `S30_HIGHCPU_NVME` × 2. Search deployment deleted afterward |
| `T24` | P1 | 5 — Lifecycle | Live `pause` (`ONCE ...@pause`) & paused-cluster guardrail (scale/patch while paused skipped) | Not started | — | — | — |
| `T25` | P1 | 5 — Lifecycle | Live `resume` (`ONCE ...@resume`) & verify cluster returns to `IDLE` | Not started | — | — | — |
| `T26` | P2 | 5 — Lifecycle | Post-resume 60-minute pause cooldown handled gracefully without crashing run | Not started | — | — | — |
| `T27` | P1 | 5 — Lifecycle | Arbitrary dot-path `patch` (e.g., `diskWarmingMode` / `backupEnabled`) & named `preset` | Not started | — | — | — |
| `T28` | P1 | 6 — Cleanup | `autoCleanupOneTimeTags: true` removes expired `sched_*` `ONCE` tags on `IDLE` cluster, keeps others | Not started | — | — | — |
| `T29` | P2 | 6 — Cleanup | `autoCleanupOneTimeTags: false` preserves expired `ONCE` tags (Terraform/IaC mode) | Not started | — | — | — |
| `T30` | P1 | 7 — Security | `blockedPatchPaths` (`terminationProtectionEnabled false`, `paused` in patch, disabling backups) | Partial Pass | 1.0.11 | `sched_t30_blocked = patch terminationProtectionEnabled false@DAILY 23.15` | Preview (`dryRun` on): `patch terminationProtectionEnabled false` flagged `Patch path ... blocked by security policy` with `isCurrentlyNoOp: true` and empty diff. `paused` and `backupEnabled` paths and `runScheduler` enforcement not yet run |
| `T31` | P1 | 7 — Security | Spend caps block `scale M200` (> `maxInstanceSize`) and `disk 4096` (> `maxDiskSizeGB`) | Partial Pass | 1.0.11 | `sched_t31_tier = scale M200@DAILY 23.30`; `sched_t31_disk = scale disk 4096@DAILY 23.45` | Preview: `scale M200` blocked (`exceeds max bound "M80"`) and `scale disk 4096` blocked (`exceeds maxDiskSizeGB 2048`). `dryRun` on, so no mutation. Combined `M10;disk 4096` form and `runScheduler` enforcement not yet run |
| `T32` | P1 | 7 — Security | `protectedTags` (`environment: production`) blocks `pause` (`block_pause`) & all (`block_all`) | Pass | 1.0.11 | `environment = production`; `sched_t32_pause = pause@DAILY 23.00`; `sched_test_daily = scale M20@DAILY 23.00` | Preview with `environment: production`: `pause` blocked under `block_pause` (`Pause blocked on protected cluster (protectedTagMode=block_pause)`). Under `block_all`, `sched_test_daily` scale blocked (`Cluster matches protectedTags (protectedTagMode=block_all)`). `environment` tag removed and `protectedTagMode` restored to `block_pause` |
| `T33` | P1 | 7 — Security | Malformed tag fault isolation (`sched_broken = NOT_A_VALID_RULE` warns; valid rules still run) | Pass | 1.0.11 | `sched_t33_broken = NOT_A_VALID_RULE`; `sched_t33_good = scale M20@DAILY 22.00` | Preview: `sched_t33_broken` warned `missing "@" separator: NOT_A_VALID_RULE`. Valid `sched_t33_good` (22:00 IST, `scale M20`) and `sched_test_daily` still evaluated with 0 errors. Temporary tags removed |
| `T34` | P2 | 8 — Alerts | Run summary webhook (Google Chat tested; Slack/Teams/Discord/generic untested → max `Partial Pass`) & `webhookMode` | Partial Pass | 1.0.7 | — | Google Chat run summary received: `DRY RUN \| Bucket 2026-12-11T12:00 \| Scanned 3 \| Applied 0 \| DryRun 1 \| Skipped 0 \| Errors 0` with the `[DRY_RUN]` line. Slack, Teams, Discord, and generic webhooks are untested |
| `T35` | P2 | 8 — Alerts | Daily 9 AM 24h digest in `defaultTimezone` + daily idempotency lock (`daily_digest:YYYY-MM-DD`) | Not started | — | — | — |
| `T36` | P1 | 8 — Alerts | 5-function modular delegation (`runScheduler` → `evaluateAndApplyCluster` + `sendNotifications`) | Pass | 1.0.12 | — | Atlas function logs for run `run_1796997600030_4702` (19:30 IST) show separate `runScheduler`, `evaluateAndApplyCluster` (per cluster, `Cluster0` and `test-m10`), and `sendNotifications` entries. Logs contain only IDs, counts, and versions |
| `T43` | P1 | 8 — Alerts | Client-secret expiry reminder: one Google Chat message per local day while `clientSecretExpiresAt` is within 30 days | Pass | 1.0.13 | — | 1.0.12 run `run_1796997600030_4702` (19:30 IST) failed: the dispatcher had no `client_secret_expiry` route, so no message and no lock. Fixed in 1.0.13 (`dispatchNotification` in `src/notifier.js`, commit `52caaee`). 1.0.13 run `run_1796998500029_9947` (19:45 IST) sent the reminder to `google_chat`. Chat message received and confirmed: "Atlas Scheduler runtime client secret expires in 7 days (2026-12-18T17:21:07+05:30). Re-run npm run install:atlas before then so scheduled scaling keeps working. The installer reuses the service account and stores a new secret." 20:00 IST run did not re-send (day lock). Secret more than 30 days out sends nothing: covered by unit tests only |
| `T37` | P1 | 9 — Upgrade | `npm run upgrade -- --dry-run` (reads bundle version, `Touches Secrets: NO`, `Touches M0 State: NO`) | Pass | 1.0.8, 1.0.9, 1.0.12 | — | Verified on 1.0.7→1.0.8, 1.0.8→1.0.9, and 1.0.11→1.0.12 dry runs: read installed bundle version, reported diff, `WEBHOOK_URL secret: already configured (preserved)`, `Touches M0 State: NO`, made zero Atlas changes |
| `T38` | P1 | 9 — Upgrade | `npm run upgrade` (atomic draft, prompts only for missing settings, preserves config/secrets/audit) | Pass | 1.0.11, 1.0.12, 1.0.13 | — | Verified on 1.0.10→1.0.11 (draft `6b1bf8f5c794064ae6531cea`) and 1.0.11→1.0.12 (draft `6b1c01628dfc24af6bc37e37`, 2026-12-11 ~19:28 IST): updated all 5 functions atomically, added `clientSecretExpiresAt` and `clientSecretReminderDays` non-destructively to `SCHEDULER_CONFIG`, preserved existing config keys (`dryRun: true`, `Asia_Kolkata`, `google_chat`, `catchUpWindowMinutes: 60`), secrets (`ATLAS_CLIENT_ID`, `ATLAS_CLIENT_SECRET`, `WEBHOOK_URL`), trigger schedule, and M0 state. Read-back on 1.0.12: all 5 functions match the local bundle and stamp `1.0.12`. The 1.0.12 upgrade left `dryRun: true` in place (Phase 4 not started) |
| `T39` | P3 | 9 — Upgrade | Rollback path (Atlas Deployment History or `git checkout <prev>` + `npm run upgrade`) | Not started | — | — | — |
| `T40` | P0 | 10 — Teardown | Terminate `test-m10` and clean up `scheduler-e2e-test` | Not started | — | — | — |
| `T41` | P0 | 10 — Teardown | Rotate/revoke Org Owner key, exposed webhooks, temporary DB user & `~/.atlas-scheduler-state-uri` | Not started | — | — | — |
| `T42` | P1 | 4 — Scaling | Bounded catch-up (`catchUpWindowMinutes`): partial failure retries only failed actions next cycle; succeeded actions locked and never retried | Pass | 1.0.17 | `sched_t42_catchup = scale M20@ONCE 2026-12-12 09.20` | Set 25 minutes in the past (inside `catchUpWindowMinutes: 60`, no prior lock). 09:45 IST run `run_1797048900039_7405` (1.0.17) caught up (`isCatchUp: true`, `scheduledBucketKey: 2026-12-12T03:45`, `status: applied`, `Scale cluster to M20`) and wrote lock `6b1bdad228fdc80003e44e1f:test-m10:t42_catchup:2026-12-12T03:45`. 10:00 IST run `run_1797049800525_7109` did not retry (`actionsApplied: 0`, total execution count 1) |

**Version** is the scheduler release that produced the result. **Tested tags** are the exact key and value used on `test-m10`.

---

## Phase 0 — Clean Slate & Prerequisites

### `T01` — Clean previous installation
1. In Atlas UI, open any existing `atlas-scheduler` project.
2. Terminate `scheduler-state` (and any other clusters in that project), then delete the project.
3. Under Organization → Access Manager, revoke any old `atlas-scheduler-runtime*` Service Accounts and old install-time API keys.
- **Pass:** No `atlas-scheduler` project or stale `atlas-scheduler-runtime` Service Account exists.

### `T02` — Create install-time key & test cluster
1. Create a Programmatic API Key with **Organization Owner** and add **only your laptop's current public IP** to its IP Access List. (Never stored in Atlas Secrets.)
2. Create project `scheduler-e2e-test` with one dedicated **M10** cluster named `test-m10` (e.g., AWS `AP_SOUTH_1`).
- **Pass:** `test-m10` is `IDLE`.

### `T03` — Local pre-flight
```bash
git log -1 --oneline
npm test
npm run build
```
- **Pass:** All unit tests pass with 0 failures; all 5 bundles in `atlas-app/functions/*.js` build under 100,000 characters.

---

## Phase 1 — Automated Installation & Discovery

### `T04` — Run `npm run install:atlas`
Run from repo root:
```bash
npm run install:atlas
```
At the prompts:
- Organization ID + Org Owner Public & Private keys
- Cloud provider & an M0-capable region
- Runtime auth: `[1]` (Create new OAuth2 Service Account `atlas-scheduler-runtime`)
- Default timezone (e.g., `Asia_Kolkata` or `UTC`)
- Notification channel (Slack / Google Chat / Teams / Discord / Generic / Skip)
- Confirm outbound IP addresses are displayed with the official MongoDB docs link and bulk-added to the Service Account.
- **Pass:** Installer exits `0` after deploying in a single atomic draft and verifying all resources.

### `T05` — Verify Atlas resources
In Atlas UI → `atlas-scheduler` project:
- M0 cluster `scheduler-state` is `IDLE` and linked as `mongodb-atlas`.
- 5 functions exist: `runScheduler`, `evaluateAndApplyCluster`, `sendNotifications`, `previewUpcomingEvents`, `getAuditHistory`.
- Values exist: `ATLAS_ORG_ID`, `SCHEDULER_CONFIG` (`dryRun: true`, `windowMinutes: 15`, `autoCleanupOneTimeTags: true`), `SCHEDULER_PRESETS`, `SCHEDULER_VERSION`.
- Secrets exist: `ATLAS_CLIENT_ID`, `ATLAS_CLIENT_SECRET` (and `WEBHOOK_URL` if configured).
- Trigger `atlasTagSchedulerTrigger` is enabled on `*/15 * * * *`.
- **Pass:** All resources present and match expected values.

### `T06` — Least-privilege RBAC
Grant `atlas-scheduler-runtime` **Project Cluster Manager** on `scheduler-e2e-test` only (via `npm run grant-projects` or Atlas UI).
- **Pass:** Service Account has `Organization Read Only` at org level and `Project Cluster Manager` only on `scheduler-e2e-test`.

### `T07` — Org discovery & scope filters
In Atlas UI → Functions → `previewUpcomingEvents`, run:
```js
exports({ days: 7 })
```
- **Pass:** Returns JSON with `summary.clustersScanned >= 1`, includes `test-m10`, automatically excludes `atlas-scheduler` M0, and returns no `403`.

### `T08` — Secret redaction
Inspect Atlas Function Logs for `previewUpcomingEvents` and `runScheduler`, and inspect `atlas_scheduler` documents.
- **Pass:** Zero API keys, OAuth tokens, client secrets, or webhook URLs appear anywhere.

---

## Phase 2 — Dry-Run, Preview & Audit State

### `T09` — Global `dryRun: true`
On `test-m10`, add:
- `sched_tz` = `Asia_Kolkata`
- `sched_test_scale` = `ONCE YYYY-MM-DD HH.MM@scale M20` (pick a time in the current 15-min bucket)

1. Run `previewUpcomingEvents({ days: 7 })` → verify M10 → M20 diff.
2. Run `runScheduler({})`.
3. Run `getAuditHistory({ days: 1 })`.
- **Pass:** `test-m10` stays `M10`; `runs` and `executions` record `status: "dry_run"`.

### `T10` — Per-cluster `sched_dry_run` & `sched_enabled`
1. Set `sched_enabled` = `false` on `test-m10` → run `previewUpcomingEvents({ days: 7 })` → verify `test-m10` produces 0 events.
2. Remove `sched_enabled`, set `sched_dry_run` = `true` (later, after global `dryRun` is `false`, verify it still dry-runs this cluster).
- **Pass:** Kill-switch and per-cluster dry-run override work as expected.

### `T11` — `getAuditHistory` filters & M0 TTL indexes
Run `getAuditHistory` with filters:
```js
exports({ days: 1, clusterName: "test-m10", status: "dry_run" })
```
Check indexes on `atlas_scheduler.runs`, `executions`, `locks`.
- **Pass:** Filtered results match; TTL indexes exist (`runs`/`executions`: 90d, `locks`: 7d).

### `T12` — Pure-JS Timezone & DST
Test `sched_tz` with `Asia_Kolkata`, `America_New_York`, and `UTC+05.30`, and run `previewUpcomingEvents({ days: 7, outputTimezone: "Asia_Kolkata" })`.
- **Pass:** Local timestamps and UTC conversions are accurate without `Intl`.

---

## Phase 3 — Schedule Grammar, Precedence & Control Tags

### `T13` — All schedule types
Add tags covering `DAILY`, `MON-FRI`, `SAT+SUN`, `DOM 1+15`, and `ONCE YYYY-MM-DD HH.MM UTC`. Run `previewUpcomingEvents({ days: 35 })`.
- **Pass:** All 5 schedule types appear at their expected dates/times.

### `T14` — Precedence rules
Add a recurring rule and a `ONCE` rule targeting the same bucket; also add a `sched_preset` and an inline rule of the same action type.
- **Pass:** `ONCE` overrides recurring in the same bucket; inline tag overrides `sched_preset`.

### `T15` — Named profile presets (`sched_preset`)
Set `sched_preset` = `weekday_scale` (or another profile in `SCHEDULER_PRESETS`) and run `previewUpcomingEvents({ days: 7 })`.
- **Pass:** Profile rules expand and appear with `source: "preset:..."`.

### `T16` — `sched_snooze_until`
Set `sched_snooze_until` to 1 hour in the future (in `sched_tz`) alongside a matching rule. Run `previewUpcomingEvents` and `runScheduler`.
- **Pass:** Mutations are suppressed until the snooze timestamp passes.

### `T17` — Org-wide `blackoutWindows`
Add a `blackoutWindows` entry in `SCHEDULER_CONFIG` covering the current time. Run `runScheduler`.
- **Pass:** Mutations are suppressed during the blackout window with a clear reason. Remove the blackout window afterward.

---

## Phase 4 — Live Mutations: Scaling

> **Switch to live mode:** In Atlas UI → Triggers → Values → `SCHEDULER_CONFIG`, set `"dryRun": false`, Save, and Deploy.

### `T18` — Live explicit scale up & idempotency lock
1. Set `sched_p1_scale_up` = `ONCE YYYY-MM-DD HH.MM@scale M20` (current 15-min bucket).
2. Run `runScheduler({})` **twice** in the same bucket.
- **Pass:** Run 1: `actionsApplied: 1`, `test-m10` scales `M10` → `M20`. Run 2: `actionsApplied: 0` (blocked by `locks`).

### `T19` — Live relative scale & scale back to `M10`
Once `test-m10` is `IDLE` at `M20`:
1. Set `sched_p1_rel_down` = `ONCE YYYY-MM-DD HH.MM@scale -1` (or `scale down 1`).
2. Run `runScheduler({})`.
- **Pass:** `test-m10` scales `M20` → `M10`.

### `T20` — Per-cluster scale bounds & no-op detection
1. On `M10`, set `sched_min_tier` = `M10`, `sched_max_tier` = `M20`, and `ONCE ...@scale M30` → verify clamped/blocked at `M20`.
2. On `M10`, set `ONCE ...@scale M10` → run `runScheduler({})`.
- **Pass:** No-op detected; skipped without sending an unnecessary `PATCH`.

### `T21` — Auto-scaling, disk, nodes & region filter
Test `scale M10;autoscale M10-M30`, `scale M10;autoscale off`, `disk`, `nodes`, and `region` filter (verify diff in `previewUpcomingEvents` and apply `autoscale M10-M30` → `autoscale off` live on `test-m10`).
- **Pass:** Auto-scaling toggles cleanly and returns to off.

### `T22` — Analytics-only tier scaling
Test `scale analytics M20` / `scale analytics +1`.
- **Pass:** Applies to active analytics nodes (`nodeCount > 0`), or warns/skips cleanly when no analytics nodes exist.

### `T23` — Dedicated Atlas Search node scaling
Test `scale search +1` / `scale search_nodes` (mark `N/A` if no dedicated Search nodes are provisioned on `test-m10`).
- **Pass:** Scales Search deployment via `/search/deployment`, or marked `N/A`.

---

### `T42` — Bounded catch-up & partial-failure retry (`catchUpWindowMinutes`)
1. With `dryRun: false` and `catchUpWindowMinutes: 60`, set a `ONCE` rule whose scheduled time is 15–30 minutes in the past (still inside the 60-minute catch-up window, with no lock recorded yet).
2. Wait for the next 15-minute run.
3. Verify the missed rule executes (`isCatchUp: true`, `scheduledBucketKey` set to the original bucket) and writes a lock keyed by `scheduledBucketKey`.
4. Wait for the following 15-minute run and verify the already-succeeded rule is **not** retried (`actionsApplied: 0`, `skippedCount: 0`).
- **Pass:** Failed/missed action inside `catchUpWindowMinutes` is automatically caught up; once succeeded, its lock prevents any retry in subsequent cycles. (Multi-cluster 3-succeed/2-fail partial failure and expiry boundary are also covered by unit tests.)

## Phase 5 — Live Mutations: Pause, Resume & Patch

### `T24` — Live pause & paused-cluster guardrail
1. On `IDLE` `test-m10`, set `sched_pause` = `ONCE YYYY-MM-DD HH.MM@pause` and run `runScheduler({})`.
2. Once **Paused**, add a `scale M20` rule for the current bucket and run `runScheduler({})`.
- **Pass:** Cluster pauses; scaling while paused is skipped with a warning.

### `T25` — Live resume & return to `IDLE`
Set `sched_resume` = `ONCE YYYY-MM-DD HH.MM@resume` and run `runScheduler({})`.
- **Pass:** `actionsApplied: 1`; `test-m10` resumes and reaches `IDLE` in Atlas UI.

### `T26` — Post-resume 60-minute pause cooldown
Within 60 minutes of resuming, trigger a `pause` rule on `test-m10`.
- **Pass:** Atlas cooldown error is caught, logged/audited cleanly, and does not crash the run.

### `T27` — Arbitrary dot-path `patch` & named `preset`
1. Set `ONCE ...@patch diskWarmingMode FULLY_WARMED` (or `patch backupEnabled true`) and run `runScheduler({})`.
2. Define a custom patch preset in `SCHEDULER_PRESETS` and trigger `ONCE ...@preset <name>`.
- **Pass:** Both apply and are reflected in Atlas UI.

---

## Phase 6 — Automatic `ONCE` Tag Cleanup

### `T28` — `autoCleanupOneTimeTags: true`
Leave an expired `sched_*` `ONCE` tag alongside a non-scheduler tag (e.g., `owner: qa`) on `IDLE` `test-m10`. Run `runScheduler({})` with `dryRun: false`.
- **Pass:** Expired `sched_*` `ONCE` tag is removed automatically; `owner: qa` and active recurring `sched_*` tags remain.

### `T29` — `autoCleanupOneTimeTags: false`
Set `autoCleanupOneTimeTags: false` in `SCHEDULER_CONFIG`, leave an expired `sched_*` `ONCE` tag, and run `runScheduler({})`.
- **Pass:** Expired `ONCE` tag is NOT removed. Restore `autoCleanupOneTimeTags: true` afterward.

---

## Phase 7 — Security Guardrails & Fault Isolation

### `T30` — `blockedPatchPaths` & `blockDisablingBackups`
Add tags for `patch terminationProtectionEnabled false`, `patch paused true`, and `patch backupEnabled false`. Run `previewUpcomingEvents` and `runScheduler`.
- **Pass:** All blocked by security policy; `actionsApplied: 0`.

### `T31` — Spend caps (`maxInstanceSize`, `maxDiskSizeGB`)
Add `ONCE ...@scale M200` and `ONCE ...@scale M10;disk 4096`. Run `previewUpcomingEvents` and `runScheduler`.
- **Pass:** Both blocked; `test-m10` untouched.

### `T32` — `protectedTags`
Add `environment` = `production` + a `pause` rule on `test-m10`.
1. With `protectedTagMode: "block_pause"`, verify `pause` is blocked.
2. With `protectedTagMode: "block_all"`, verify `scale` is also blocked.
3. Remove `environment: production` afterward.
- **Pass:** Protected cluster guardrails block as configured.

### `T33` — Malformed tag fault isolation
Add `sched_broken` = `NOT_A_VALID_RULE` alongside `sched_valid` = `DAILY 23.00@scale M20`. Run `previewUpcomingEvents({ days: 7 })`.
- **Pass:** Clear parse warning for `sched_broken`; `sched_valid` still evaluates normally.

---

## Phase 8 — Multi-Channel Notifications & Daily 9 AM Digest

### `T34` — Run summary webhook & `webhookMode`
Configure an `https://` `WEBHOOK_URL` (e.g., Google Chat or Slack) and test `webhookMode: "actions_and_errors"`, `"all"`, `"errors_only"`, and `"off"`.
- **Pass:** Formatted summary arrives in the configured channel when expected and stays silent when suppressed.

### `T35` — Daily 9 AM 24-hour digest
Set `dailyDigestEnabled: true`, `dailyDigestHour` to the current local hour in `defaultTimezone`, and run `runScheduler({})` **twice** in that hour.
- **Pass:** Run 1 sends a 24-hour upcoming-events digest and writes `daily_digest:YYYY-MM-DD` lock. Run 2 sends no duplicate digest. Restore `dailyDigestHour: 9`.

### `T36` — 5-function modular delegation
Inspect Atlas Triggers → Logs after a `runScheduler` run.
- **Pass:** Separate log entries appear for `runScheduler`, `evaluateAndApplyCluster`, and `sendNotifications`, all redacted.

### `T43` — Runtime client-secret expiry reminder
With `clientSecretExpiresAt` inside the next 30 days and a Google Chat `WEBHOOK_URL`, wait for two `runScheduler` runs on the same local day (and one on the next day, if practical).
- **Pass:** One Chat message on the first run names the expiry and tells the operator to re-run `npm run install:atlas`. The second run the same day sends no duplicate. A secret more than 30 days out sends nothing.

---

## Phase 9 — Non-Destructive In-Place Upgrade & Rollback

### `T37` — Upgrade dry run
```bash
npm run upgrade -- --dry-run
```
- **Pass:** Prints installed version from `runScheduler`, target version, `Touches Secrets: NO`, `Touches M0 State: NO`, and function plan.

### `T38` — Live in-place upgrade
```bash
npm run upgrade
```
- **Pass:** Prompts only for missing settings, deploys atomically in one draft, preserves `dryRun: false`, existing Secrets, and all M0 audit history.

### `T39` — Rollback path
Verify rollback via Atlas Triggers Deployment History (or `git checkout <prev>` + `npm run upgrade`).
- **Pass:** Previous version restores cleanly without data loss.

---

## Phase 10 — Cleanup & Post-Test Security

### `T40` — Terminate test cluster
Terminate `test-m10` and delete `scheduler-e2e-test` (leave `atlas-scheduler` M0 only if you want to keep audit history).
- **Pass:** Zero billable clusters left running.

### `T41` — Rotate credentials & clean local files
1. Revoke/delete the install-time Org Owner API key.
2. **Rotate the Google Chat webhook** (the URL was printed in the terminal transcript during `T04`). Regenerate it in the Space settings, then update the `WEBHOOK_URL` secret in Atlas.
3. Delete any temporary read-only state-DB user, its IP access entry, and `~/.atlas-scheduler-state-uri`.
- **Pass:** No stale credentials remain locally or in Atlas.

---

## Results Log

Add one line per completed test or session (newest first).

| Date (IST) | Test ID(s) | Result | Notes |
|---|---|---|---|
| 2026-12-12 10:00 | `T42` | Pass | Removed analytics node (`nodeCount: 0`) on `test-m10`. Armed `sched_t42_catchup = scale M20@ONCE 2026-12-12 09.20` (25 min in the past, inside `catchUpWindowMinutes: 60`). 09:45 IST run `run_1797048900039_7405` (1.0.17) caught up (`isCatchUp: true`, `scheduledBucketKey: 2026-12-12T03:45`, `applied`, scaled `test-m10` M10 → M20) and wrote the bucket lock. 10:00 IST run `run_1797049800525_7109` did not retry (`actionsApplied: 0`, execution count 1). Phase 4 complete; restored `dryRun: true` and scaled `test-m10` back to `M10` |
| 2026-12-12 01:00 | `T22`, `T23` | Pass | Provisioned 1 `M10` analytics node and 2 `S20_HIGHCPU_NVME` dedicated Search nodes on `test-m10`. `T23`: 00:45 IST run `run_1797016500005_7708` (1.0.17) applied `scale search +1` (`S20_HIGHCPU_NVME` → `S30_HIGHCPU_NVME`, reached `IDLE`; Search deployment deleted afterward). `T22`: 01:00 IST run `run_1797017400003_7303` (1.0.17) applied `scale analytics M20` (`M10` → `M20` while electable stayed `M10`) |
| 2026-12-12 00:00 | `T21` | Pass | 1.0.16 deployed (draft `6b1c3e5a57a2ecd8e0b824e8`, 23:48 IST) after 1.0.15 failed the 23:45 IST off run (`run_1797012900031_6923`) with Atlas 400 `max instance size must be unset when auto-scaling is disabled`. 00:00 IST run `run_1797013800028_3088` applied `t21_autoscale_off` (`errorCount: 0`); `test-m10` `autoScaling.compute.enabled: false`, `scaleDownEnabled: false`. Preview checks for `disk`, `nodes`, and `region` passed earlier (not applied live) |
| 2026-12-11 23:30 | `T21` | Untested | 1.0.14 deployed (draft `6b1c39558dfc24af6bc4c673`, 23:27 IST). 23:30 IST autoscale-off run `run_1797012000035_1647` failed with 400 `min instance size must be unset when scale down is disabled`. Second fix in working tree (not committed or deployed). Off rule removed from `test-m10` to stop retries |
| 2026-12-11 23:25 | `T21` | Untested | 23:00 IST autoscale on applied. 23:15 IST autoscale off failed (Atlas 400: down-scaling needs autoscale enabled, because `scaleDownEnabled` stayed true). Fixed in 1.0.14 (`scaleDownEnabled` set to false when disabling). Off step needs re-run. Preview checks for disk, nodes and region passed (not applied live) |
| 2026-12-11 22:45 | `T20` | Partial Pass | Max bound enforced (`t20_clamp` blocked, 22:00 IST run, no PATCH). No-op confirmed (`t20_noop_at_m20`, 22:45 IST run, skipped, IDLE M20). The 22:20 IST run of `t20_noop` (`scale M20`) ran against an M10 cluster and applied M10 → M20; it was not a valid no-op result. Min bound not exercised |
| 2026-12-11 21:41 | `T19` | Pass | 21:30 IST run `run_1797004800560_1061` scaled `test-m10` M20 → M10 (`scale down 1`), IDLE |
| 2026-12-11 21:02 | `T18`, `T19` | Pass / In progress | Phase 4 live: `dryRun: false` deployed (`6b1c0e79b83439a02c7df6bb`, 20:23 IST). Removed `sched_test_daily = scale M20@DAILY 23.00` from `test-m10` before going live so it would not scale at 23:00. 20:45 run applied `p1_scale_up` (M10 → M20). 21:00 run applied nothing (lock). `T19` tag set for the 21:30 run |
| 2026-12-11 20:19 | `T43` | Pass | User confirmed the 19:45 IST Google Chat message text. Expiry, days remaining, and re-run instruction match the code. The >30-day case is unit-tested only |
| 2026-12-11 20:15 | `T17` | Pass | Blackout window set in `SCHEDULER_CONFIG` (deployment `6b1c0a94c794064ae653bd84`) covering the 20:15 IST run, plus test tag `sched_t17_blackout = scale M20@ONCE 2026-12-11 20.20` on `test-m10`. Run `run_1797000300019_4069` recorded the rule as `skipped` with `Active blackout window: T17 blackout test` and applied 0 actions. Blackout and tag removed afterward (deployment `6b1c0cb3b83439a02c7de8f4`) |
| 2026-12-11 20:00 | `T43` | Partial Pass | 1.0.13 live (draft `6b1c02e7c794064ae6537aa8`, deployed ~19:35 IST). 19:45 run sent the client-secret reminder to `google_chat`. 20:00 run did not attempt it (day lock present). Chat message text still to be visually confirmed |
| 2026-12-11 19:30 | `T43`, `T36` | Fail / Pass | First 1.0.12 scheduled run (`run_1796997600030_4702`): the client-secret reminder failed with `Cannot access member 'actionsApplied' of undefined` because the `sendNotifications` dispatcher had no `client_secret_expiry` route. No Chat message and no lock written. The run itself completed (3 clusters scanned, 0 applied, 0 errors) and logs showed separate `runScheduler`, `evaluateAndApplyCluster`, and `sendNotifications` entries (`T36`). Fixed locally with `dispatchNotification` in `src/notifier.js` (119/119 unit tests, bundles rebuilt); redeploy and re-test pending |
| 2026-12-11 19:28 | `T37`, `T38` | Pass / Pass | Upgrade dry run and live upgrade 1.0.11→1.0.12 (draft `6b1c01628dfc24af6bc37e37`). Read-back: all 5 functions stamp `1.0.12` and match the local bundle; `SCHEDULER_CONFIG` has `clientSecretExpiresAt` `2026-12-18T11:51:07Z` and `clientSecretReminderDays` 30; `dryRun` still `true`; secrets `ATLAS_CLIENT_ID`, `ATLAS_CLIENT_SECRET`, `WEBHOOK_URL` present; trigger `*/15` enabled |
| 2026-12-11 19:03 | `T32` | Pass | `protectedTagMode` set to `block_all` on the Triggers app and deployed (draft). Preview with `environment: production` on `test-m10`: `sched_test_daily` scale blocked (`Cluster matches protectedTags (protectedTagMode=block_all)`). Removed `environment` tag and restored `block_pause` (deployed). Verified cluster tags are only `sched_tz` and `sched_test_daily` |
| 2026-12-11 18:56 | `T30`, `T31`, `T32`, `T33` | Partial / Partial / Partial / Pass | Preview on `test-m10` (`dryRun` on): `terminationProtectionEnabled` patch blocked; `M200` and `disk 4096` blocked by spend caps; `pause` blocked by `protectedTags` (`block_pause`); malformed tag warned while valid rules still evaluated. Temporary tags removed (GET verified: only `sched_tz` and `sched_test_daily` remain). `runScheduler` enforcement, `block_all`, and remaining patch paths still to test |
| 2026-12-11 18:13 | `T12` | Pass | `sched_tz` set to `America_New_York` on `test-m10`. Preview gave `timestampUtc` 2026-12-12T04:00Z and `timestampLocal` 2026-12-11T23:00:00-05:00 with `outputTimezone` America_New_York; default output in Asia_Kolkata gave 09:30 IST. Restored `Asia_Kolkata`. DST covered by unit tests only |
| 2026-12-11 17:50 | `T11` | Fail | TTL and unique indexes missing on `atlas_scheduler` (`runs`, `executions` only `_id`; `locks` absent). `ensureIndexes` swallows errors. Read-only DB user `scheduler_readonly_check` created for the check (remove at T41) |
| 2026-12-11 17:33 | `T09`, `T34` | Pass / Partial | Dry-run audit row and Google Chat summary confirmed. `test-m10` still M10. Only Google Chat tested |
| 2026-12-11 17:30 | `T09` | In progress | Tags added at 17:29:34 IST for the 17:30 run (ONCE 17.31, scale M20, dry run) |
| 2026-12-11 17:28 | `T07`, `T08` | Pass / Partial | Atlas UI preview: `clustersScanned` 3, `scheduler-state` excluded, 0 events, 0 warnings. Preview logs clean |
| 2026-12-11 17:40 | `T04`, `T05`, `T06` | Pass | Fresh install (user ran it). Verified read-only: Atlas resources, App Services functions (bundle 1.0.7), values, secrets, `*/15` trigger, and SA scope. Secret values can't be read back, so the `WEBHOOK_URL` content is unverified |
| 2026-12-11 17:30 | `T01` | Pass | `atlas-scheduler` project deleted (approved). Org projects now: DemoEnv, Paytm Demo, Prithvi Demo, Temp, Test, scheduler-e2e-test, temp1 |
| 2026-12-11 17:25 | `T01`, `T03` | Restart | Pushed `3b012ac` to `origin/main`. T03 re-passed (100/100). Deleted M0 `scheduler-state` (DELETING) and old runtime SA (approved) |
| 2026-12-11 17:10 | `T04`, `T05`, `T06` | Pass / Partial Pass | Installer run by user. Verified state project, M0 IDLE, runtime SA scope. Installer fixes: masked secret prompts, `SCHEDULER_REGION` now applied or rejected. Google Chat webhook URL was printed in the terminal transcript, so it must be rotated (T41) |
| 2026-12-11 16:58 | `T02` | Pass | `test-m10` reached `IDLE` (M10, AWS `AP_SOUTH_1`, MongoDB 9.0.9) |
| 2026-12-11 16:55 | `T01` | Pass | Deleted leftover Service Account `atlas-scheduler-runtime` (approved). No service accounts remain in `APAC-Demo` |
| 2026-12-11 16:50 | `T01`, `T02` | Partial / In progress | Read-only inventory of `APAC-Demo`. Org `apiAccessListRequired` set to `true` (approved). Created project `scheduler-e2e-test` and cluster `test-m10` (M10, AWS `AP_SOUTH_1`, `CREATING`). Atlas CLI session expired, so project and cluster were created via Admin API with the same key |
| 2026-12-11 16:30 | `T03` | Pass | `92/92` unit tests passing; all 5 bundles built under 100,000 chars (max 91,129) |
