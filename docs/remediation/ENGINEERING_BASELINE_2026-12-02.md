# ShuleDesk refreshed engineering baseline — 2026-12-02

## Exact source baseline

- Default branch: `master` at merge commit `8d7b55988efc975bbd9b8b2199be96efa967b4c4` (PR #6).
- Remediation branch was fast-forwarded to that exact commit before edits.
- Working tree was clean.
- Exact-master CI: run `46935702513`, conclusion `success`.
- PRs #1–#6 and every commit from repository baseline `5ddef9bf9abefb0f29ef463c22f1bc081991191b` were inspected. Earlier fixes remain in history and are not treated as proof without current source/tests.

## Canonical migrations and schema

- `db/migrations` contains 54 ordered SQL files, from `20251201000001_neon_postgres_prerequisites.sql` through `20261202000010_storage_deletion_idempotency.sql`.
- Combined migration-content digest at refresh: `37eb6d0f291bd8d5a5b3e49a36e6518a5d5657441a69491b14760e8cd891b892`.
- A disposable migrated PostgreSQL 16-compatible database reports 54 migration records.
- The current schema contains `school_memberships`, `membership_roles`, `staff_registration_requests` and `system_settings`; it does **not** contain a table or view named `school_members`.
- Runtime migration remains forbidden. `DATABASE_URL_UNPOOLED` is confined to explicit operator/CI migration commands.

## Runtime and CI

- Node `22.x`, Next.js 16.4.6, React 19.2.6, Better Auth 1.7.29, PostgreSQL/Neon, Kysely/SQL, private Cloudflare R2, AzamPay, Beem, SMTP, Vercel and GitHub Actions remain the architecture.
- CI installs locked dependencies; runs type/lint/unit, fresh migration, auth preflight, upgrade/idempotency, DB/auth/storage/browser, RLS/static SQL, history-secret, dependency and production-build gates.
- The current main-branch CI is green, but provider/Production acceptance remains independently blocked as recorded in the register.

## Current dependency and trust-boundary findings

1. **ONB-001:** Later migration `20260101000018_platform_provisioning.sql` already makes direct `register_school()` calls fail closed unless the exact database setting is `on` or the caller is a platform admin. The page mirrors this policy, but the server action does not check it before invoking SQL. Existing tests do not cover missing/invalid settings, platform-admin direct registration, limit retention and application-level denial as one contract.
2. **JOIN-001 / STAFF-001:** The join UI offers `parent` and role key `administrator`; SQL accepts staff-only roles including legacy `administrator`; canonical roles use `school_admin`. The action expects status text while SQL returns UUID. Both staff functions reference absent legacy `school_members`; approval cannot create canonical `school_memberships`/`membership_roles`.
3. **AUTH-CLAIM-001:** Guardian claim redirects inside a broad catch and returns raw exception messages, so a successful framework redirect can be treated as failure and database details can leak.
4. **QA-002:** Current Playwright coverage has two journeys and does not constitute role-aware product acceptance.
5. **PERM-001:** TypeScript role/permission keys differ from canonical SQL (`owner`/`administrator`, `users.manage`, `finance.expenses` versus `school_owner`/`school_admin`, `members.manage`, `finance.manage_expenses`, plus other catalogue drift).
6. **DEBUG-001 / DEBUG-002:** `/debug` exposes context/request data to any active school member, and the staff-request page lacks an application-layer permission requirement.
7. **DOC-001:** Active reports and the architecture map still cite the earlier `6520340` baseline or historical Supabase runtime and must be consolidated after code remediation.

## Safety boundary

No Production database, provider, object storage, deployment, environment, customer data or governance setting was changed. All schema work must be forward-only and validated on disposable PostgreSQL with fresh-install, upgrade and idempotent-rerun evidence.
