# Changelog

All notable changes to **Atlas Tag Scheduler** are documented in this file.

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
