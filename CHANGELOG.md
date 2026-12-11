# Changelog

All notable changes to **Atlas Scheduler** are documented in this file.

## [1.0.17]
### Fixed
- Webhook senders in `src/notifier.js` did not check HTTP response status codes, so a rate-limited response (such as Google Chat HTTP 429 when two messages are sent within the same second) was silently ignored and logged as `sent: true`. All webhook senders now check `statusCode`, retry once after 1.5s on HTTP 429 or 5xx, and return `{ sent: false, statusCode, reason }` on non-2xx responses.

## [1.0.16]
### Fixed
- `scale ...;autoscale off` still failed in Atlas after 1.0.15, with `Compute auto-scaling max instance size must be unset when auto-scaling is disabled`. Disabling compute auto-scaling now also removes `maxInstanceSize` from the patch.

## [1.0.15]
### Fixed
- `scale ...;autoscale off` still failed in Atlas after 1.0.14, with `Compute auto-scaling min instance size must be unset when scale down is disabled`. Disabling compute auto-scaling now also removes `minInstanceSize` from the patch.

## [1.0.14]
### Fixed
- `scale ...;autoscale off` failed in Atlas with `Compute auto-scaling must be enabled to enable down-scaling`. Disabling compute auto-scaling now also sets `scaleDownEnabled` to false in the same patch.

## [1.0.13]
### Fixed
- The client-secret expiry reminder failed in the deployed `sendNotifications` function because its dispatcher had no route for the `client_secret_expiry` type, so it fell through to the run-summary sender and threw. Routing now lives in `dispatchNotification` in `src/notifier.js`, covered by unit tests.

## [1.0.12]
### Added
- Daily reminder on the configured webhook when the runtime client secret expires within `clientSecretReminderDays` (default 30). One message per local day. It tells the operator to re-run `npm run install:atlas` before scheduled scaling stops.
### Changed
- New service accounts are created without an initial secret, then the secret is minted for 8760 hours (365 days, the Atlas maximum) on the secrets endpoint. The installer records `clientSecretExpiresAt` and warns if Atlas returns a shorter lifetime.
- `npm run upgrade` reads the in-use secret's expiry and stores it. It does not rotate the secret.

## [1.0.11]
### Added
- Bounded catch-up window (`SCHEDULER_CONFIG.catchUpWindowMinutes`, default `60`, set `0` to disable): missed or failed actions are automatically retried on subsequent 15-minute cycles until they succeed or age past the catch-up window.
- Per-cluster immediate lock persistence and `clusterWorker` fault isolation: locks are keyed by `scheduledBucketKey` and written immediately after each cluster succeeds, so if a cycle partially fails (e.g. 3 of 5 succeed, 2 fail or throw), only the 2 failed actions are retried next cycle and the 3 succeeded ones are never retried.
### Changed
- `autoCleanupOneTimeTags` now waits until expired `ONCE` tags age past `catchUpWindowMinutes` so failed one-time rules are not deleted before catch-up can retry them.
- Across different buckets in the catch-up window, a newer scheduled rule in the same category supersedes an older missed rule.

## [1.0.10]
### Changed
- Tag rule syntax flipped from `<schedule>@<action>` to `<action>@<schedule>` (e.g. `scale M20@DAILY 23.00`, `pause@ONCE 2026-12-20 09.00 Asia_Kolkata`) so rules read naturally ("do X at Y").
### Fixed
- Recurring schedules (`DAILY`, `DOM`, day-of-week) now emit a warning when unexpected trailing tokens (such as a timezone) are supplied instead of silently ignoring them.

## [1.0.9]
### Fixed
- Removed `createIndex` calls: Atlas App Services Functions reject them (`command createIndexes is not supported`), so every run logged five index warnings.
- Lock uniqueness no longer depends on an index: lock documents use `_id = lockKey`, which MongoDB enforces natively.
### Changed
- Retention is enforced by each run through `pruneExpired`. TTL indexes on `runs`, `executions`, and `locks` remain optional for operators.

## [1.0.8]
### Fixed
- State indexes were never created: `ensureIndexes()` swallowed every error. It now returns each failure, and `runScheduler` reports them as run warnings (`State index setup failed: ...`).
- Idempotency lock: the unique `lockKey` index is required for it to hold under concurrent runs. It is now reported as missing when it cannot be created.
### Added
- Retention fallback in code: `pruneExpired` removes runs and executions older than `auditRetentionDays` and locks older than 7 days after each run, so audit data stays bounded even without TTL indexes.

## [1.0.7]
### Added
- `docs/MANUAL_TEST_PLAN.md`: the full live-Atlas manual test plan with a living status summary, new-feature tests (N1–N8), and a results log. Linked from `README.md`.

## [1.0.6]
### Changed
- Synced `README.md` and `REQUIREMENTS.md` with the 5-function modular architecture (`runScheduler`, `evaluateAndApplyCluster`, `sendNotifications`, `previewUpcomingEvents`, `getAuditHistory`), multi-channel notifications, daily 9 AM digest, and interactive missing-setting prompts during `npm run upgrade`.

## [1.0.5]
### Changed
- Refactored App Services deployment into **5 modular Atlas Functions**: `runScheduler` (orchestrator), `evaluateAndApplyCluster` (per-cluster worker), `sendNotifications` (webhook & daily digest worker), `previewUpcomingEvents` (read-only preview), and `getAuditHistory` (read-only audit query).
- Each function bundles only the modules it needs (`getAuditHistory` ~13 KB, `sendNotifications` ~16 KB) and emits structured, secret-redacted logs (`safeLog`) without passing credentials or webhook URLs across function arguments.

## [1.0.4]
### Fixed
- Function bundles exceeded App Services' 100,000-character source limit (`PUT .../functions` returned 400 during `npm run upgrade`). The build now strips full-line comments, blank lines, and indentation from bundled module source, bundles are about 87 KB, and `build-functions.mjs` fails the build if any bundle exceeds the limit.
- Added `test/bundleSize.test.js` to guard the size limit, JavaScript syntax validity, and the version stamp.

## [1.0.3]
### Fixed
- `npm run upgrade` and `npm run install:atlas` crashed with `parseTimezone is not a function` when prompting for the default timezone. Both scripts now use `isSupportedTimezone` from `src/timezone.js`.

## [1.0.2]
### Added
- Multi-channel webhook notifications: Slack, Google Chat (Google Space), Microsoft Teams, Discord, and generic HTTPS webhooks (`webhookChannel` auto-detected or configured explicitly).
- Daily 9 AM 24-hour upcoming-events digest in `SCHEDULER_CONFIG.defaultTimezone` (`dailyDigestEnabled: true`, `dailyDigestHour: 9`), protected by a daily idempotency lock.
- Installer (`npm run install:atlas`) now prompts for default timezone and preferred notification channel (or skip).
- Upgrader (`npm run upgrade`) now detects newly introduced settings missing from previous installs (such as `defaultTimezone` and `WEBHOOK_URL`) and prompts only for those, merging non-destructively without touching existing config or secrets.

### Changed
- Default `autoCleanupOneTimeTags` is `true`. Cleanup still removes only expired `sched_*` one-time rule tags, and only when the cluster is `IDLE` and the run is not a dry run.

## [1.0.1]
### Added
- Analytics-only tier scaling (`scale analytics_tier ...`) and relative tier stepping (`+N`/`-N`, `up`/`down`).
- Automatic tier fallback on capacity and invalid-tier errors (scale up, scale down, and explicit tiers).
- Dedicated Atlas Search node scaling (`scale search ...`, `search_nodes`).
- Snooze (`sched_snooze_until`), org-wide `blackoutWindows`, per-cluster min/max tier bounds, and fallback to autoscaling bounds.
- Auto-cleanup of expired `ONCE` tags (`autoCleanupOneTimeTags`).
- Richer webhook notifications with per-execution highlights.
- `npm run grant:projects` to grant the runtime Service Account on new projects.

### Removed
- Backup, PITR, and BI Connector example tags (`enable_pitr` preset removed).

## [Unreleased]
### Fixed
- Installer now runs every App Services change inside one deployment draft and deploys it atomically; any failure discards the draft.
- Installer no longer swallows errors (`.catch(() => {})` removed). Secrets, Values, Functions, and the Trigger are find-or-create by name, so re-runs update rather than duplicate.
- Installer no longer falls back to `apps[0]` when the `Triggers` app is not found.
- Installer waits for the M0 state cluster to reach `IDLE` before linking the Triggers app to it.
- Trigger is created with a top-level `function_id` (verified App Services v3 shape).
- Post-deploy verification fails the install if functions, trigger, values (`from_secret`), or secrets are not in place.
- Runtime Service Account is found by name and a fresh secret is minted on re-run (no duplicate Service Accounts). Granting it project roles is still a manual step.
- Outbound IP lookup is strictly region-filtered; no fallback to other regions of the same provider.
- Upgrader uses the same draft/atomic logic, reads the installed version from the stamped bundle, and no longer rewrites `SCHEDULER_CONFIG`. The runtime merges bundled defaults under the stored config.

### Changed
- README states at the top that this repository is untested against a live Atlas organization.
- Function bundles are private (`private: true`); they are still callable by Triggers and the Function console.
- Bundles stamp `SCHEDULER_BUNDLE_VERSION` for upgrade detection.

## [1.0.0] - 2026-12-10
### Added
- Serverless MongoDB Atlas cluster scheduler running on Atlas Scheduled Triggers & Functions.
- Hybrid tag & preset engine (`pause`, `resume`, `scale`, `patch`, `preset`) compliant with Atlas Resource Tag character limits.
- Pure-JS timezone & DST engine (zero `Intl` dependency).
- Repeatable (`DAILY`, `MON-FRI`, `DOM`) and one-time (`ONCE`) schedules with deterministic conflict precedence.
- `previewUpcomingEvents` (7-day default preview) and `getAuditHistory` Atlas Functions.
- Auto-provisioned M0 state & audit cluster (`runs`, `executions`, `locks` with TTL indexes).
- Security guardrails: 2-credential separation, `dryRun: true` default, `protectedTags`, `blockedPatchPaths`, spend caps (`maxInstanceSize`, `maxDiskSizeGB`), and secret redaction.
- Automated installer (`scripts/install.mjs`) with Atlas App Services ∩ M0 region filtering and Outbound IP Access List display.
- Non-destructive in-place upgrader (`scripts/upgrade.mjs`) with `--dry-run` and atomic App Services draft deployment.
