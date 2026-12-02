# ShuleDesk engineering baseline — 2026-12-02

## Repository state

- Working branch: `arena/3d0426f8-new-school-management-saas-dev` (Arena-managed; branch name cannot be changed).
- Baseline commit: `73b1575ac2a235a180e3a34b671f3db5342dc68e`.
- Current `origin/master`: `7fde088e691f063d439b569b89bce887c4b9df5e`, merge of baseline PR #4.
- Working tree at inspection: clean.
- Baseline PR #4: merged. GitHub Actions run `46894492673`, job `143507100326`: passed. Vercel deployment status for that commit: failed; logs require owner Vercel access.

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

- Canonical schema source: 53 forward-only files under `db/migrations`.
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

- 30 test-support/source files across unit, database, auth and storage suites.
- Baseline local results at commit `73b1575`: unit 152/152; DB 163/163; Better Auth adapter lifecycle 1/1; storage 8/8; migration upgrade 39 base + 14 upgrade; RLS gates and production build passed.
- Database tests cover tenant isolation, role escalation, parent boundaries, attendance, finance, fee calculations, installments, late fees, settlement, reconciliation, SMS and unmatched payments.
- Storage tests cover approved upload, cross-school denial, confirmation mismatch, private download and deletion.
- Important gaps: full browser journeys, live SMTP/R2/AzamPay/Beem, Vercel runtime configuration, scheduled-run observation, backup restore and complete HTTP-level auth lifecycle.

## Baseline CI and deployment evidence

- GitHub Actions: `https://github.com/qountau/new-school-management-saas-development/actions/runs/46894492673` — success.
- Job: `https://github.com/qountau/new-school-management-saas-development/actions/runs/46894492673/job/143507100326` — every configured step passed, including Gitleaks and build.
- Vercel status: failed for deployment `dpl_AaZKGGfSHJJbNb749nVomYyF4JkB`; no credentials are available here to inspect logs. This is pre-existing external evidence, not a local build failure.

## Outstanding findings and regression risks

- Exact Neon project/branch identity is not proven by matching database names; readiness currently detects database/schema/role mismatches but requires a stronger non-secret target identity contract.
- Better Auth role behavior must be independently tested for unrelated-table denial and required function access.
- HTTP/server-action auth lifecycle coverage remains incomplete.
- MFA disablement/recovery/freshness enforcement needs deeper route-level evidence.
- R2 dry-run needs broader edge-case tests (pagination, service/reference errors and invalid requests), although destructive calls are already spy-protected.
- Security-definer volume and broad feature surface make authorization regressions the principal database risk.
- Live provider assumptions remain unverified locally.
- Vercel failure remains externally blocked and prevents a fully verified release.
- Branch protection cannot be inspected with the current GitHub integration permission.

## Change-control baseline

No application code was modified before this baseline was completed. Subsequent work must use the permanent issue IDs and update the issue register and traceability matrix after each sequential issue.
