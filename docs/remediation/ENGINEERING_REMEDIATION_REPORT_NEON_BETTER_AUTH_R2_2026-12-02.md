# Engineering remediation report — Neon, Better Auth and private R2

**Date:** 2026-12-02
**Baseline:** `e6d571bb7f50ccc0f3442c21ed2b1e44a0ed77ed`
**Target branch:** `arena/3d0426f8-new-school-management-saas-dev`

## Release decision

**NO-GO — BLOCKED — OWNER ACTION REQUIRED.**

The code and disposable-PostgreSQL verification may pass, but Production release remains blocked until the owner configures a real Neon Preview branch, SMTP, private R2, GitHub/Vercel secrets, enrolls every human platform administrator in TOTP, executes identity/recovery rehearsals, and obtains successful AzamPay/Beem sandbox evidence. No Production deployment, credential rotation, payment, destructive cleanup or external-data mutation was performed.

## Architecture decision

Self-managed Better Auth was selected. Neon Managed Better Auth was evaluated conceptually but not selected because this release requires application-controlled, server-enforced TOTP enrollment, recovery codes, short freshness/step-up rules, database isolation tests and an explicit stable UUID migration. No verified evidence available in this environment established that the managed offering met all mandatory controls. This is not a claim that the managed product cannot support them.

Runtime uses Neon's pooled `DATABASE_URL`; migrations require direct `DATABASE_URL_UNPOOLED`. Better Auth stores users, credentials, sessions, verification records, endpoint rate limits and MFA secrets in the isolated `better_auth` schema. Private R2 stores file bytes. PostgreSQL remains the business and authorization source of truth.

## Identity migration and compatibility

Migration `20261202000001_better_auth_identity.sql` creates Better Auth tables and copies each existing identity using the exact existing UUID. The existing `auth.users` table is retained only as a compatibility identity anchor because business foreign keys reference it. It no longer owns production passwords, sessions, reset tokens or MFA. A Better Auth user hook creates/updates the matching compatibility identity for new users.

Legacy password hashes are deliberately not copied into Better Auth. Existing users are marked as previously verified based on the trusted migrated account population, but must use Better Auth's mailed recovery flow to establish a Better Auth credential. New users must verify email before sign-in. Password reset revokes all sessions. Sessions are database-backed, individually revocable and multi-device capable.

Rollback is forward-only: restore from the pre-migration backup or deploy a new corrective migration. Do not edit or remove applied SQL files.

## Authentication controls

- Better Auth is the only application authentication dependency.
- Production fails closed without `APP_URL`, a 32+ character `BETTER_AUTH_SECRET`, database connectivity, or mail settings when delivery is required.
- Verification and reset messages use configured SMTP; links are never returned to administrators, rendered as previews or logged.
- Endpoint throttling is database-backed.
- TOTP and recovery codes are provided by Better Auth's two-factor plugin.
- Trusted-device bypass is disabled and MFA failures have account lockout.
- A platform administrator without enrolled MFA is redirected to enrollment.
- Platform operations require an MFA-authenticated session created within ten minutes; older sessions must reauthenticate.
- Setup and recovery tokens are Better Auth-managed, short-lived and one-time.

## PostgreSQL and RLS

All prior RLS and transaction-local identity boundaries remain. Runtime DAL operations use `SET LOCAL ROLE` and transaction-local request identity. Better Auth tables have RLS enabled and no application-role grants. Migrations run through a direct owner connection. Session-level advisory locks are not used by runtime workers; R2 cleanup now uses an expiring tokenized row lease. Transaction-level advisory locks remain valid for short atomic database operations.

Automated settlement and scheduled work now resolve to explicit, credential-less system actors (`…0101` and `…0102`) instead of selecting the first human administrator. They have no Better Auth credential account.

## Financial evidence

`unmatched_payments` now records expected amount/currency separately from nullable provider amount/currency. Missing provider evidence remains `NULL`; application fallbacks that substituted order values were removed. Provider responses logged to payment events are allow-listed summaries, not raw response bodies. Existing immutable rows were backfilled as historical evidence and remain auditable.

## Reconciliation

GitHub invokes `/api/cron/platform-sync` every five minutes. The HTTP retry budget now fits the five-minute job timeout. Worker output must contain every non-negative integer tally and cannot report more outcomes than claimed orders. The daily Vercel schedule remains a fallback, not a five-minute SLA.

## Private R2

Upload keys are generated server-side under the tenant prefix. Signed intents bind tenant, actor, object key, filename, MIME type, size, SHA-256 and expiry. Confirmation performs HEAD size/type verification before metadata insertion. Downloads require tenant permission before a short-lived URL is issued. A 5 GiB school quota and per-user hourly limit are checked. Cleanup paginates the application prefix, excludes referenced/new objects, records audit counts and uses a pooled-safe lease. Production destructive cleanup was not run.

## CI gates

CI covers locked install, TypeScript, lint, unit tests, forward migrations, previous-state upgrade/idempotency, database/RLS isolation, storage integration, static SQL write audit, full-history secret scanning, tracked-secret patterns, obsolete auth dependency/fallback scanning, dependency audit and production build.

## Required owner runbook

1. Create Neon Production and Preview branches and separate least-privilege runtime/direct-owner credentials.
2. Back up Production and rehearse all forward migrations against a restored Preview copy.
3. Configure `APP_URL`, `BETTER_AUTH_SECRET`, SMTP, R2, cron, AzamPay and Beem secrets in Vercel/GitHub; never commit values.
4. Verify DNS/email deliverability and perform registration, verification, recovery, global session revocation, two-device session revocation, TOTP, recovery-code and lockout tests.
5. Bootstrap the first owner with `npm run bootstrap:owner -- owner@example.com "Name"`; confirm email delivery and enroll TOTP immediately.
6. Validate cross-tenant RLS using restricted Neon roles.
7. Run R2 self-test only against a non-Production bucket; test dry-run cleanup before deletion.
8. Obtain AzamPay and Beem sandbox evidence; do not make a real payment as a release test.
9. Run the complete verification list from `README.md`, archive logs, then reassess the NO-GO decision.

## Verification classification

Local commands and exact counts belong in the final pull-request report. Neon Preview/Production, SMTP deliverability, R2 account policy, Vercel deployment, GitHub scheduled invocation, AzamPay and Beem are **NOT VERIFIED / BLOCKED — OWNER ACTION REQUIRED** in this sandbox.

## Local verification results

Disposable PostgreSQL 16 and local application checks on 2026-12-02:

- TypeScript: PASS.
- ESLint: PASS with one pre-existing Next.js navigation warning, zero errors.
- Unit: PASS, 138/138 tests across 30 suites.
- Migration upgrade: PASS, 38 prior-state + 9 forward upgrades; idempotent rerun.
- Database/RLS/finance/auth integration: PASS, 160/160 tests across 42 suites.
- Private storage integration: PASS, 8/8 tests.
- Restricted-role RLS gate: PASS.
- Static SQL/write audit: PASS, 221 source files and 410 SQL operations; zero bypass-dependent operations.
- Dependency audit: PASS, zero known vulnerabilities.
- Next.js Production build: PASS, 47 routes generated/validated.
- Better Auth live local session endpoint: PASS (`200`, unauthenticated result `null`).
- Missing SMTP signup behavior: PASS fail-closed check (`500`, transaction rolled back, no user persisted).

External provider and hosted-environment checks remain NOT VERIFIED as stated above.
