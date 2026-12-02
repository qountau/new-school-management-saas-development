# ShuleDesk second-pass engineering remediation report

**Date:** 2026-12-02
**Branch:** `arena/3d0426f8-new-school-management-saas-dev`
**Baseline:** `cc0e716f5fdc4f4770fb2719afef19c89f6b8d8a`
**Decision:** code-complete and locally verified; **not authorized or verified for Production deployment**.

## Executive assessment

This pass preserves the Next.js/TypeScript, Neon PostgreSQL, Better Auth, Kysely/SQL, private Cloudflare R2, Vercel and GitHub Actions architecture. It removes legacy bootstrap SQL from the deployment path, strengthens migration integrity, separates Better Auth database access, corrects unverifiable historical payment evidence, adds audited review workflows, makes storage quota/deletion state persistent, and replaces state-changing GET reauthentication.

No Production database, R2 bucket, payment/refund, credential, deployment, or live scheduler was changed. Real Neon role behavior, SMTP delivery, AzamPay callbacks, Cloudflare R2 lifecycle behavior, Vercel execution, and GitHub scheduling remain owner-controlled release checks.

## Status matrix

| Area | Implemented | Local evidence | Live status |
|---|---|---|---|
| Migration runner | Direct URL requirement, advisory lock, checksum/drift detection, validated filenames, per-file transactions | Fresh 52-migration run and previous-state upgrade/idempotency passed | Not run on Neon |
| Payment evidence | Legacy provider values cleared unless provenance exists; expected/provider evidence separated; immutable observations and resolutions | DB suite 160/160 passed | Provider sandbox not tested |
| School unmatched review | Tenant-scoped list/detail, evidence history and audited decisions | Typecheck, RLS audit, DB tests and build passed | Not deployed |
| Platform unmatched review | Separate platform-admin workflow and audited apply/refund/dismiss decisions | DB tests and build passed | Not deployed |
| Better Auth isolation | Dedicated `AUTH_DATABASE_URL`, `better_auth_runtime` privileges/RLS and narrow identity bridge | Fresh migration, role-isolation DB tests and build with a distinct login passed | Neon roles not configured |
| Verification/activation | Conservative legacy verification provenance; owner activation secret delivered by email and not returned to admins | Typecheck/unit/build passed | SMTP delivery not tested |
| Password/session controls | Shared password policy and session revocation on reset | Unit/source/build checks passed | Browser/live-email flow not tested |
| TOTP | Persistent atomic replay-consumption guard; browser-only QR rendering | Migration/typecheck/build passed | End-to-end authenticator flow not browser-tested |
| Reauthentication | GET mutation removed; page plus POST server action added | Source/typecheck/build passed | Browser flow not tested |
| Uploads | Atomic quota reservation, idempotent confirmation, size/type/checksum checks | Storage emulator 8/8 passed | Real R2 not tested |
| Deletion | Pending/failed/deleted lifecycle and bounded worker retries | Storage tests and build passed | Real R2 retry behavior not tested |
| Cleanup | One bounded page/run, persisted cursor, lease, reference batching and grace period | Unit/storage tests and RLS audit passed | Live bucket and cron not tested |
| Reconciliation | Existing GitHub five-minute schedule and Vercel fallback preserved | Repository configuration/source tests only | Live schedule execution not verified |
| Dependency security | Locked QR dependency; audit clean | `npm audit --audit-level=moderate`: 0 vulnerabilities | Re-run before release |

## Exact verification results

Executed against disposable PostgreSQL on `127.0.0.1:5434`; no Production systems were contacted.

- Fresh migration: **52/52 migrations applied**.
- Previous-state upgrade: **39 prerequisite/base + 13 upgrade migrations**, canonical settlement contract, and idempotent rerun passed.
- `npm run ci`: **exit 0**.
  - TypeScript: passed.
  - ESLint: passed with one pre-existing internal-navigation warning.
  - Unit tests: **138/138 passed**.
  - Database integration/isolation tests: **162/162 passed**, including concurrent persistent TOTP replay consumption.
  - Storage emulator tests: **8/8 passed**.
  - Restricted-role RLS gate: passed.
  - Static SQL/RLS audit: **232 source files / 421 SQL operations**, no operation bypassed RLS for `authenticated`.
  - Production build: passed; **49 static-generation entries**, all routes compiled.
- `npm audit --audit-level=moderate`: **0 vulnerabilities**.
- `git diff --check`: passed.

The hosted GitHub Actions run and its pinned Gitleaks action are not represented as passed until the branch is pushed and GitHub reports success.

## Material implementation notes

1. Historical unmatched rows are not retroactively labelled provider-confirmed. Expected order amount/currency remain available; provider amount/currency are nullable and require explicit provenance.
2. New verified settlement callbacks continue through the established settlement API, which now records provider evidence explicitly.
3. Applying an unmatched payment requires confirmed evidence and database-level status guards. Platform and school workflows are intentionally separate.
4. Better Auth and application pools must use different URL usernames in Production. The deployment role must have only the grants established for `better_auth_runtime`; the application role receives no Better Auth table access.
5. Migration files are checksum-tracked. A changed previously-applied file fails closed; do not “repair” this by deleting migration history.
6. Deleted files immediately disappear from reads, while metadata remains for retry/audit until object deletion succeeds.
7. TOTP QR data is rendered in-browser from the enrollment response and is not placed in a URL or server log.

## Remaining blockers and limitations

- Configure and verify separate Neon direct migration, pooled application, and Better Auth credentials/roles in Preview.
- Exercise registration, email verification, legacy activation, recovery, global session revocation, TOTP enrollment/replay/recovery, and POST reauthentication in a real browser.
- Verify SMTP sender/domain and delivery without exposing links in logs or admin UI.
- Run provider-sandbox late-payment, duplicate callback, mismatched evidence and reconciliation tests without real charges/refunds.
- Run R2 upload, checksum metadata, deletion retry and multi-page cleanup against a non-Production bucket.
- Confirm GitHub scheduled workflows and Vercel cron invocation logs in an authorized Preview deployment.
- Perform accessibility/browser regression checks for the new review and security pages.
- Establish backup/restore evidence, monitoring/alerts, retention policy and incident runbooks.
- Older historical documents mentioning Supabase or Drizzle describe superseded phases; README and this report are authoritative for the current runtime.

## Deployment checklist (approval required)

1. Review this branch and obtain approval for Preview migration and auth-policy changes.
2. Back up the target database and prove restore in a disposable environment.
3. Create least-privilege Neon roles and set distinct `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, and `AUTH_DATABASE_URL`; verify usernames differ.
4. Run the migration command once using the direct URL; retain output and checksum history.
5. Configure Better Auth secret, trusted origin, SMTP, R2, payment, cron and worker secrets in Preview only.
6. Execute the browser/auth, payment sandbox, R2 and scheduler checks listed above.
7. Review unmatched-payment queues before any apply/refund decision; never infer provider evidence.
8. Run GitHub CI and require all checks, including Gitleaks and dependency audit.
9. Obtain explicit Production authorization, schedule maintenance/rollback, then deploy and monitor.
10. Rotate any temporary Preview credentials and document the release evidence.

## Delivery

Direct branch archive:

`https://github.com/qountau/new-school-management-saas-development/archive/refs/heads/arena/3d0426f8-new-school-management-saas-dev.zip`
