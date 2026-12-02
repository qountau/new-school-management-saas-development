# ShuleDesk engineering baseline — 2026-12-02

## Repository state

- Working branch: `arena/3d0426f8-new-school-management-saas-dev` (Arena-managed; branch name cannot be changed).
- Refreshed baseline commit and current `origin/master`: `65203407ad4fce896f361c4d947a88b842ce1a5b`, merge of PR #5. The Arena-managed working branch was fast-forwarded to this exact commit; no separate branch can be created in this session.
- Working tree at refreshed inspection: clean.
- PR #5 merged without a recorded GitHub review. Pull-request CI run `46908629256` and exact-master push CI run `46908763107` passed.
- Vercel reports “Deployment has completed” for exact master commit `6520340` and links deployment `7ntavowdD3CEWuCpZBq8CR97nB4m`. This is deployment-status evidence only: the integration exposes no runtime logs, Production alias, environment inventory or `/api/health` response, so Production readiness and the historical schema mismatch remain unverified.

## Current architecture and critical dependencies

1. **Next.js 16 / React 19 / TypeScript** serves App Router pages, server actions and route handlers. Node.js 22.x is declared in `package.json` and CI.
2. **Better Auth 1.7.29** is the sole runtime authentication system. `src/lib/better-auth.ts` uses Kysely's PostgreSQL dialect through the dedicated pool in `src/db/auth.ts`, with `schemaName: "better_auth"`.
3. **Neon/PostgreSQL** is the business and authentication datastore. `DATABASE_URL` is pooled runtime access; `AUTH_DATABASE_URL` is a distinct pooled auth login; `DATABASE_URL_UNPOOLED` is restricted to explicit migrations.
4. **Business DAL** modules call `withUser()` in `src/lib/db.ts`, which starts a transaction, enters the validated application role and sets the request subject so PostgreSQL RLS remains authoritative.
5. **Authentication identity bridge** keeps Better Auth UUIDs aligned with `auth.users`, preserving profile, membership, guardian, audit and finance foreign keys.
6. **Cloudflare R2** is private object storage. `src/dal/files.ts` controls reservation, signing, confirmation, authorization and deletion; `src/lib/storage/*` controls keys, signatures, provider calls and cleanup.
7. **Payments** use AzamPay clients plus database-bound settlement tokens, `settlement_service`, exact amount/currency checks, idempotency and unmatched-payment review. Platform and school review paths are separate.
8. **Workers** are authenticated by bearer secret, bounded, lease/transaction guarded and exposed under `/api/cron/*`. GitHub invokes platform reconciliation every five minutes; Vercel keeps a daily fallback.
9. **Email/SMS** use SMTP/Nodemailer and Beem respectively. Owner activation/recovery links are delivered by email and never returned to administrators.
10. **Deployment** targets Vercel; CI runs on GitHub Actions with PostgreSQL 16 and pinned action revisions.

## Feature inventory

- Platform administration: dashboard, school provisioning/state, owner activation, subscriptions, platform invoices/payments, support, audit and unmatched-payment review.
- School administration: settings, campuses, membership/roles, staff, academic years/terms/classes and onboarding.
- Students/guardians: admissions, enrollment, guardian relationships/invitations and parent portal.
- Academic operations: attendance/corrections, examinations/results, reports and timetable.
- Finance: fee structures, invoice generation, discounts, installments, receipts, payment allocation/verification/reversal, expenses, late fees, online payments and unmatched review.
- Communications: announcements, notifications, SMS outbox, reminders and invitation flows.
- Documents: quota reservations, signed upload/download, checksum/size/MIME confirmation, authorization, deletion retry and orphan cleanup.
- SaaS billing: trial/grace/past-due lifecycle, plan changes, renewal invoices, checkout, reconciliation and late-payment evidence.
- Experience: responsive navigation, validation, filters/search, English/Swahili resources, manifest/offline pages.

## Database and migration overview

- Canonical schema source: 54 forward-only files under `db/migrations`; the latest is `20261202000010_storage_deletion_idempotency.sql`.
- Retired bootstrap and Drizzle schema paths are absent.
- Runner: `scripts/lib/migrate.mjs` requires a direct URL, validates filenames/versions, rejects runtime roles/read-only connections, takes a session advisory lock, records SHA-256 checksums, rejects drift and applies each file transactionally.
- Approximate schema surface from migration source: 98 table declarations, 240 function declarations, 129 policies and 72 triggers. There are 214 security-definer declarations, making search-path, grants and caller checks a critical review area.
- Latest migrations cover Better Auth identities/rate limits/role isolation/TOTP replay, unmatched evidence, storage lifecycle/indexes and the Better Auth rate-limit ID correction/read-only cleanup inspection.

## Existing security controls

- RLS plus application-layer context and permissions.
- Composite tenant foreign keys and school-prefixed document keys.
- Dedicated `authenticated`, `better_auth_runtime`, `settlement_service` and `maintenance_service` boundaries.
- Security-definer functions use explicit empty search paths in current remediation code.
- Better Auth verified email, database rate limits, revocable sessions, password policy, TOTP/recovery codes, lockout and persistent replay consumption.
- Exact bearer comparison for cron/webhook access.
- Encrypted payment credentials, settlement token domain binding, exact currency/amount checks and append-only audit/payment evidence.
- Private R2, constrained short-lived signatures, reservations and checksum verification.
- CI secret scanning, tracked-env blocking, obsolete dependency checks, dependency audit and RLS gates.

## Existing automated coverage

- 33 named `*.test.mjs` files across unit, database, auth and storage suites.
- Exact-master hosted CI `46908763107` passed every configured gate. The refreshed isolated AUTH-001 proof on commit `6520340` applied all 54 migrations to an empty disposable database, passed auth preflight, passed 7/7 auth HTTP/schema/readiness tests, passed 7/7 focused Better Auth DB tests and passed the 39-base + 15-upgrade/idempotent-rerun migration test.
- Database tests cover tenant isolation, role escalation, parent boundaries, attendance, finance, fee calculations, installments, late fees, settlement, reconciliation, SMS and unmatched payments.
- Storage tests cover approved upload, cross-school denial, confirmation mismatch, private download and deletion.
- Important gaps: full browser journeys; live SMTP/R2/AzamPay/Beem; Vercel runtime configuration and public Production access; scheduled-run observation; backup restore; and owner-run Production migration/preflight. HTTP-level registration, password recovery, session and MFA behavior now has isolated integration coverage.

## Baseline CI and deployment evidence

- Exact-master GitHub Actions: `https://github.com/qountau/new-school-management-saas-development/actions/runs/46908763107` — success; job `143558112593` passed every configured step. Its only annotation warns that pinned actions still target deprecated Node.js 20 action runtimes and are being forced to Node.js 24.
- Vercel commit status: success for deployment `7ntavowdD3CEWuCpZBq8CR97nB4m`. No Vercel credentials/runtime logs, environment names/scopes, Production alias, deployment-protection settings or health response are available to this session.
- The reconciliation workflow has no manual or scheduled run history. GitHub secret-name inventory and branch-protection APIs return `403 Resource not accessible by integration`; the repository has no GitHub Environments and the visible ruleset list is empty.

## Outstanding findings and regression risks

- The configured endpoint/port/database fingerprint contract is implemented and tested, but authoritative Neon project/branch identity still requires owner comparison in Neon Console.
- Better Auth schema, role isolation and HTTP lifecycle pass in disposable PostgreSQL. Production still lacks owner-run target/preflight output and post-deployment health/runtime evidence.
- Required SMTP, non-Production R2, AzamPay sandbox, Beem, browser workflows and scheduled reconciliation remain externally unverified.
- Vercel deployment status is successful, but public Production accessibility, alias, protection settings, environment scopes and runtime behavior remain blocked on owner access.
- No reconciliation workflow execution is visible. Branch protection remains uninspectable (`403`), no rulesets are visible, and PR #5 merged without recorded independent review.
- CI has no traceability completeness gate, and current remediation documents still contain stale commit/run evidence beyond the AUTH-001 row.

## Change-control baseline

No application code was modified before this baseline was completed. Subsequent work must use the permanent issue IDs and update the issue register and traceability matrix after each sequential issue.
