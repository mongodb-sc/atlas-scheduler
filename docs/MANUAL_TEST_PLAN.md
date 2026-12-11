# Atlas Scheduler — Manual Live Test Plan

This is the living checklist for live testing against a real MongoDB Atlas organization. Update the **Status** and **Results log** sections as we go. Unit tests (`npm test`) cover the logic; this plan covers what only a live org can prove.

**Status legend:** `Not started` · `In progress` · `Pass` · `Fail` · `Blocked` · `Skipped`

Test cluster: `test-m10` (dedicated M10) in project `scheduler-e2e-test`, `sched_tz` = `Asia_Kolkata`. Keep credits low and terminate `test-m10` when testing is done.

---

## Status Summary

| Phase | Area | Status | Evidence |
|---|---|---|---|
| Pre | Clean slate and prerequisites | Pass | Test project and `test-m10` created |
| P0 | Install and cluster discovery | Pass | Installer completed; preview lists clusters; no 403 |
| P0 | Dry run writes audit, no mutation | Pass | Dry-run audit rows in `atlas_scheduler` |
| P1.1 | Live scale up (M10 → M20) | Pass | `p1_scale_up` applied 2026-12-10 20:55 UTC (lock written for the 20:45 bucket) |
| P1.1 | Idempotency lock (second run in same bucket) | Needs confirmation | Lock row exists, but a second same-bucket run was not explicitly recorded |
| P1.1 | Scale back down to M10 | Not started | No `p1_scale_down` execution recorded yet |
| P1.2 | Live pause | Pass | `pause` applied 2026-12-10 21:30 UTC (lock written for the 21:30 bucket) |
| P1.2 | Live resume | Pass | `resume2` applied 2026-12-11 08:45 UTC (14:15 IST); `paused` true → false |
| P1.2 | Cluster returns to `IDLE` after resume | Needs confirmation | Not yet verified in the Atlas UI |
| P1.3 | Arbitrary `patch` / named `preset` | Not started | — |
| P2.1 | Security policy guardrails | Not started | — |
| P2.2 | Malformed tag fault isolation | Not started | — |
| P2.3 | Non-destructive in-place upgrade | In progress | Upgrade attempts failed (`parseTimezone` fixed in 1.0.3; bundle-size limit fixed in 1.0.4); not yet deployed |
| P3 | Webhook notifications | Not started | — |
| P3 | Cleanup | Not started | — |
| New | Daily 9 AM 24h digest | Not started | — |
| New | Google Chat / multi-channel notifications | Not started | — |
| New | Upgrade prompts for missing settings | Not started | — |
| New | 5-function modular deployment | Not started | — |
| New | Automatic ONCE tag cleanup | Not started | — |

---

## Before You Start

1. Confirm the repo is on the latest commit you intend to test: `git log -1 --oneline`.
2. Create one install-time Programmatic API key with **Organization Owner**. Restrict its access list to your current public IP. This key stays on your machine and is never stored in Atlas Secrets. Rotate it after testing.
3. Create a separate project `scheduler-e2e-test` with one dedicated **M10** named `test-m10`. Pause, resume, and scale only work on dedicated clusters, so the free M0 cannot be the test target.
4. Do **not** create the runtime Service Account yourself. Installer option `[1]` creates `atlas-scheduler-runtime` (Organization Read Only) and mints its secret.

---

## P0 — Install and Prove the Scheduler Can See Clusters

Run from the repo root:

```bash
npm test
npm run build
npm run install:atlas
```

At the prompts: Organization ID, the Org Owner public and private keys, cloud provider, an M0-capable region, runtime auth `[1]`, default timezone, and notification channel (or `Skip`).

The installer waits for `scheduler-state` to reach `IDLE`, deploys inside one draft, and verifies that functions, trigger, values, and secrets exist. It also bulk-adds that region's Atlas Functions outbound IPs to the Service Account. If that fails, the process exits with code 1 and prints a `curl` command. Run it before continuing. Do **not** disable "Require IP Access List" and do **not** use `0.0.0.0/0`.

**Then, in Atlas:**
1. Confirm project `atlas-scheduler`, M0 `scheduler-state`, the Triggers app, the functions, values `ATLAS_ORG_ID`, `SCHEDULER_CONFIG` (`dryRun: true`), `SCHEDULER_PRESETS`, `SCHEDULER_VERSION`, the secrets, and the trigger `atlasTagSchedulerTrigger`.
2. On project `scheduler-e2e-test` **only**, invite `atlas-scheduler-runtime` with **Project Cluster Manager**.
3. In the Function console, run `previewUpcomingEvents` with `exports({ days: 7 })`.

**Pass:** JSON returns, `summary.clustersScanned` ≥ 1, and no 403. This proves OAuth, the IP access list, and org listing.

---

## P0 — Dry Run Writes Audit State and Does Not Change the Cluster

On `test-m10`, add tags. Use a time 5–10 minutes ahead that falls in the current or next 15-minute window (`00`, `15`, `30`, or `45`):

| Key | Value |
|---|---|
| `sched_tz` | `Asia_Kolkata` |
| `sched_test_scale` | `ONCE 2026-12-11 HH.MM@scale M20` |

1. Run `previewUpcomingEvents` with `exports({ days: 7 })`. `test-m10` should show an M10 → M20 diff.
2. During that window, run `runScheduler` with `exports({})`, or wait for the trigger.
3. Run `getAuditHistory` with `exports({ days: 1 })`.

**Pass:** `test-m10` is still M10. Audit history has one run and one execution with status `dry_run`, stored in `atlas_scheduler` on `scheduler-state`.

---

## P1 — Live Mutations

Enable live mutations: in Atlas → `atlas-scheduler` → **Triggers → Values → `SCHEDULER_CONFIG`**, set `"dryRun": false`, save, and deploy.

> Pick an `HH.MM` inside the **current** 15-minute bucket. For example, if it is 02:08, use `02.05` so it falls in the 02:00–02:15 bucket.

### P1.1 — Live Scale Up, Idempotency, and Scale Back Down

1. Set on `test-m10`:
   - `sched_tz` = `Asia_Kolkata`
   - `sched_p1_scale_up` = `ONCE 2026-12-11 HH.MM@scale M20`
   - Remove any old `sched_test_*` tags.
2. Run `runScheduler` (`exports({})`) **twice** in the same bucket.
   - **Run 1:** `actionsApplied: 1`; `test-m10` goes to Updating (M10 → M20).
   - **Run 2:** `actionsApplied: 0`; blocked by the `locks` collection.
3. Run `getAuditHistory` (`exports({ days: 1 })`) and confirm an `applied` execution.
4. Once `test-m10` is `IDLE`, scale back to M10: replace the tag with `sched_p1_scale_down` = `ONCE 2026-12-11 HH.MM@scale M10`, then run `runScheduler`.

### P1.2 — Live Pause and Resume

Wait until `test-m10` is `IDLE`, then:
1. Set `sched_p1_pause` = `ONCE 2026-12-11 HH.MM@pause` and run `runScheduler`. **Verify:** `actionsApplied: 1`; the cluster pauses.
2. Once it shows **Paused**, set `sched_p1_resume` = `ONCE 2026-12-11 HH.MM@resume` and run `runScheduler`. **Verify:** `actionsApplied: 1`; the cluster resumes.

> Atlas enforces about a 60-minute cooldown before a resumed cluster can be paused again.

### P1.3 — Arbitrary `patch` and Named `preset`

Wait until `test-m10` is `IDLE`, then choose one:
- Inline patch: `sched_p1_patch` = `ONCE 2026-12-11 HH.MM@patch backupEnabled true`
- Named preset: `sched_p1_preset` = `ONCE 2026-12-11 HH.MM@preset enable_pitr`

Run `runScheduler` and confirm the setting in the Atlas UI.

> Note: `enable_pitr` was removed from the shipped `SCHEDULER_PRESETS` (commit `cc2e981`). Use an inline `patch` or a preset you define yourself.

---

## P2 — Guardrails, Bad Tags, and Upgrade

### P2.1 — Security Policy Guardrails

Keep `sched_tz` = `Asia_Kolkata`, remove the P1 rule tags, and add:

| Tag Key | Tag Value | Expected Result |
|---|---|---|
| `sched_block_term` | `ONCE 2026-12-11 HH.MM@patch terminationProtectionEnabled false` | **Blocked** (`blockedPatchPaths`) |
| `sched_block_spend` | `ONCE 2026-12-11 HH.MM@scale M200` | **Blocked** (above `maxInstanceSize: "M80"`) |
| `environment` | `production` | Marks the cluster as protected (`protectedTags`) |
| `sched_block_prod` | `ONCE 2026-12-11 HH.MM@pause` | **Blocked** (protected cluster) |

1. Run `previewUpcomingEvents` (`exports({ days: 1 })`). **Verify:** warnings or blocks are reported.
2. Run `runScheduler` (`exports({})`). **Verify:** `actionsApplied: 0`, `test-m10` is untouched, and `getAuditHistory` records the skip reasons.
3. Remove `environment: production` and the three `sched_block_*` tags.

### P2.2 — Malformed Tag Fault Isolation

Add:

| Tag Key | Tag Value |
|---|---|
| `sched_broken` | `NOT_A_VALID_RULE` |
| `sched_valid` | `DAILY 23.00@scale M20` |

1. Run `previewUpcomingEvents` (`exports({ days: 7 })`).
2. **Verify:** `warnings` has a clear parse warning for `sched_broken`, and `sched_valid` still appears in `events`.

### P2.3 — Non-Destructive In-Place Upgrade

From the local repo:

```bash
npm run upgrade -- --dry-run
npm run upgrade
```

**Verify on the dry run:** the installed version is read from the deployed `runScheduler` bundle; `Touches Secrets: NO`; `Touches M0 State: NO`; `SCHEDULER_CONFIG: NOT rewritten` (or the list of new keys to be added).

**Verify after the real upgrade:**
- `SCHEDULER_CONFIG.dryRun` is still `false`.
- `previewUpcomingEvents({ days: 7 })` still works.
- `getAuditHistory({ days: 1 })` still returns earlier audit rows.
- The upgrade prompts only for missing settings (`defaultTimezone`, `WEBHOOK_URL`), and the five functions are updated or created in one draft.

---

## P3 — Notifications and Cleanup

1. **Webhook (generic):** Add an `https://` webhook (Slack, Google Chat, Teams, Discord, or webhook.site). Confirm one summary per run.
2. **Daily 9 AM digest:** Set `defaultTimezone` and confirm a digest arrives at 09:00 local time listing the next 24 hours of events. Confirm it sends only once per day.
3. **Legacy auth (optional):** Reinstall with runtime auth `[3]` (API key pair) only if you need that path.
4. **Cleanup:**
   - Terminate `test-m10`.
   - Rotate the install-time Org Owner key and delete it.
   - Delete the read-only state-DB user (if created) and its IP access entry.
   - Leave the `atlas-scheduler` M0 in place if you want the audit history.

---

## New Features Since the Original Plan (to Be Tested)

| ID | Feature | Test | Status |
|---|---|---|---|
| N1 | Automatic ONCE tag cleanup (`autoCleanupOneTimeTags: true`) | After a ONCE tag expires and the cluster is `IDLE`, confirm the tag is removed. Non-`sched_*` tags stay. | Not started |
| N2 | 15-minute cadence (`windowMinutes: 15`, `*/15` trigger) | Confirm the trigger schedule in Atlas and that runs land on `:00`, `:15`, `:30`, `:45`. | Not started |
| N3 | Daily 9 AM digest in `defaultTimezone` | Confirm one digest per day at 09:00 local, listing events in the next 24 hours. | Not started |
| N4 | Google Chat channel (auto-detected) | Set a Google Chat webhook; confirm run summary and digest formatting. | Not started |
| N5 | Upgrade prompts for missing settings | On an existing install, run `npm run upgrade` and confirm it only prompts for `defaultTimezone` and the notification channel. | Not started |
| N6 | 5-function modular deployment | Confirm `evaluateAndApplyCluster` and `sendNotifications` exist; `runScheduler` delegates per-cluster work. Check `execution` logs per function. | Not started |
| N7 | Redacted logs | Confirm `safeLog` output and `atlas_scheduler` documents contain no API keys, tokens, or webhook URLs. | Not started |
| N8 | Bundle size under 100,000 chars | `npm run build` reports each bundle under the limit. | Pass (build check) |

---

## Results Log

Add one line per test session. Newest first.

| Date (IST) | Test | Result | Notes |
|---|---|---|---|
| 2026-12-11 14:15 | P1.2 resume (`resume2`) | Pass | Applied at 08:45 UTC; `paused` true → false |
| 2026-12-10 21:30 | P1.2 pause (`pause`) | Pass | Applied at 21:30 UTC |
| 2026-12-10 20:55 | P1.1 scale up (`p1_scale_up`) | Pass | Applied at 20:55 UTC after PATCH payload fix (commit `cfe76ef`) |
| 2026-12-10 | P0 install, preview, and dry run | Pass | Preview and dry-run audit confirmed |

---

## Troubleshooting Notes

- **Install fails:** paste the full `Install failed:` message.
- **`PATCH` returns 400 on `replicationSpecs` (`diskIOPS`):** `patchBuilder` must strip read-only and 0-node fields (fixed in `cfe76ef`).
- **Upgrade fails with "function source can only be at most 100000 characters":** fixed in 1.0.4 and split into modular functions in 1.0.5. Rebuild with `npm run build` and retry.
- **Cluster not resuming:** check that the tag was added before the bucket fired. ONCE rules match only inside their 15-minute window.
- **Rule did not fire:** check the window and timezone. A run only evaluates its own bucket.
