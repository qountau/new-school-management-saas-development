# Final release-readiness report — 2026-12-02

## Decision

**READY AFTER LISTED OWNER ACTIONS.** Repository-fixable findings are implemented and locally verified on disposable PostgreSQL. Production is not verified and was not changed. Neon migration/role confirmation, Vercel deployment protection/alias review, live SMTP/R2/provider checks and browser acceptance remain owner-controlled release gates.

## Highest-priority fixes

- Corrected the real Better Auth schema mismatch: adapter lifecycle testing found `better_auth."rateLimit".id` missing. Forward migration `20261202000009_cleanup_dry_run_and_auth_diagnostics.sql` adds the standard synthetic ID/primary key while preserving unique rate-limit keys.
- Added read-only auth preflight and sanitized dual-pool health readiness checks for database target name, expected role, schema, required tables, required columns and privileges.
- Made R2 cleanup dry-run strictly read-only through a testable runner and a read-only deletion-queue function.
- Reworked registration outcomes so duplicate submissions remain non-enumerating while schema/configuration and mail-delivery failures are not falsely reported as duplicate accounts. Verification delivery is now invoked explicitly so SMTP failure is observable.
- Added an actual Better Auth adapter lifecycle test covering user creation, identity bridge, session creation/revocation and single-use verification consumption.
- Removed proven-unused Drizzle schema/config/generated artifacts. `db/migrations` remains the only schema source.
- Replaced stale current setup/status/R2 documentation, pinned Node.js 22, and added current CI auth preflight/lifecycle gates.

## Verification performed

All database commands targeted disposable local PostgreSQL; no Production or external provider operation was performed.

- `npm ci`: passed; 477 packages installed, 0 vulnerabilities reported.
- Fresh `npm run migrate`: 53/53 migrations applied.
- `npm run auth:preflight`: passed with distinct `better_auth_runtime` login.
- `npm run ci`: exit 0.
  - TypeScript: passed.
  - ESLint: passed with zero warnings/errors.
  - Unit tests: 152/152 passed.
  - Migration upgrade/idempotency: 39 prerequisite/base + 14 upgrade, passed.
  - Database/RLS/payment tests: 163/163 passed.
  - Better Auth adapter lifecycle: 1/1 passed.
  - Storage emulator: 8/8 passed.
  - Restricted-role RLS gate: passed.
  - Static RLS audit: 234 source files / 421 SQL operations; no application operation bypassed RLS.
  - Production build: passed; 49 static-generation entries.
- `npm audit --audit-level=moderate`: 0 vulnerabilities.
- Current tracked environment/credential pattern gates: passed.
- Obsolete auth/Supabase runtime scan: passed; no Supabase runtime dependency.
- `git diff --check`: passed.

Hosted Gitleaks and Vercel checks must be assessed on the pushed PR. Historical heuristic scanning found pattern-like material in Git history, but no secret value is reproduced here; provider-side rotation status cannot be independently proven.

## Findings ledger

The complete per-finding ledger and earlier-remediation file/test citations are tracked in `docs/remediation/FINAL_RELEASE_READINESS_CHECKLIST_2026-12-02.md`.

## Production-only owner actions

1. Take a verified Neon backup and restore it to Preview.
2. Confirm `DATABASE_URL` and `AUTH_DATABASE_URL` target the same intended Neon project/branch/database and distinct restricted roles; configure `AUTH_DB_ROLE=better_auth_runtime`.
3. Apply migrations with the direct `DATABASE_URL_UNPOOLED` only after approval. Run `npm run auth:preflight`; expect all checks to pass.
4. Confirm the six Better Auth tables and required columns/privileges using the read-only SQL in `docs/NEON-BETTER-AUTH-OPERATIONS.md`. Confirm `/api/health` is sanitized and reports both pools ready.
5. Test `sslmode=verify-full` in Preview with the supported Neon CA/client behavior before changing Production.
6. In Vercel, choose Node.js 22.x; keep Preview protected while ensuring the public Production customer domain does not require Vercel-team SSO. Confirm Production alias, deployment commit and GitHub deployment status.
7. Verify variable presence/scope by name only for SMTP, Beem, R2, AzamPay, cron and webhook configuration. Do not copy values into tickets/logs.
8. Exercise registration, sign-in, verification, reset/session revocation, POST reauthentication, TOTP/recovery/replay and owner activation in a real browser with Preview SMTP.
9. Run `npm run r2:selftest` against a non-Production private bucket and verify normal/dry-run cleanup over multiple pages.
10. Run AzamPay sandbox reconciliation without real captures/refunds. Configure GitHub `RECONCILIATION_APP_URL` and `CRON_SECRET`, manually dispatch once, then inspect five-minute run history; retain Vercel daily fallback.
11. Configure master branch protection with required CI/Vercel checks, at least one review, conversation resolution, and no direct force-push. Repository API access could not inspect/change protection (403).
12. Require successful hosted CI/Gitleaks/Vercel checks and explicit Production authorization before merge/deploy.

## Known limitations

No Neon, Vercel settings, Production alias, SMTP, Beem, AzamPay, Cloudflare R2, Production data, real payment/refund, real message, scheduled live run, backup restore, or browser/accessibility session was independently exercised. A local build does not prove the Production schema has been migrated.
