# ShuleDesk

Multi-tenant school-management SaaS built with Next.js App Router, TypeScript, Neon PostgreSQL, self-managed Better Auth, private Cloudflare R2, AzamPay and Beem.

## Required architecture

- **Runtime database:** Neon's pooled `DATABASE_URL`.
- **Migrations/admin:** Neon's direct `DATABASE_URL_UNPOOLED`.
- **Authentication:** self-managed Better Auth in the `better_auth` PostgreSQL schema. Better Auth owns password hashing, verification/recovery tokens, revocable sessions, rate limits, TOTP and recovery codes.
- **Business identity:** Better Auth UUIDs map one-to-one to the compatibility `auth.users` identity table so existing profiles, memberships, guardian relationships, audit rows and financial history retain their UUIDs.
- **Files:** private Cloudflare R2 only. Browser uploads and downloads use short-lived, constrained signed URLs after tenant authorization.

There is no hosted auth/storage/database fallback. Missing production configuration fails closed.

## Local setup

```bash
cp .env.example .env.local
npm ci
DATABASE_URL_UNPOOLED='postgresql://…direct…' npm run migrate
npm run dev
```

Generate `BETTER_AUTH_SECRET` and `UPLOAD_INTENT_SECRET` with `openssl rand -base64 48` (two independent keys: one signs sessions, the other signs upload intents). Configure all SMTP variables: verification, recovery and owner setup links are delivered by real email and are never displayed or logged. Configure R2 using `docs/R2-SETUP.md`.

## Database deployment

`db/migrations` is the forward-only schema source of truth. Never edit a migration already applied to an environment. Runtime requests use a pooled URL; migration commands intentionally refuse to run unless `DATABASE_URL_UNPOOLED` is present.

```bash
DATABASE_URL_UNPOOLED='postgresql://…direct…' npm run migrate
npm run test:migrations
```

For an existing installation, migration `20261202000001_better_auth_identity.sql` copies stable identity UUIDs into Better Auth without copying legacy password hashes. Existing users receive a Better Auth password-recovery email before first sign-in. Take a database backup and test this path in Preview before Production.

## Verification

```bash
npm run typecheck
npm run lint
npm test
npm run migrate
npm run test:migrations
npm run test:db
npm run test:auth
npm run test:storage
npm run check:rls
npm run audit:rls
npm audit --audit-level=moderate
npm run build
npm run test:e2e
```

`npm run test:e2e` uses the production-built HTTPS harness and requires disposable PostgreSQL, Chromium and the local S3 fixture. `npm run ci:with-e2e` combines the repository checks and browser acceptance when those prerequisites are available. The existing `npm run ci` does **not** run Playwright or the full-history GitHub secret scan and must not be represented as the complete hosted gate.

Hosted CI also scans full Git history for secrets and blocks tracked environment files and obsolete hosted-service application dependencies.

## Operations

- GitHub invokes payment reconciliation every five minutes; Vercel provides the daily fallback.
- Workers use row leases or transaction-local locks, never pooled session locks.
- Automated settlement and scheduled work use explicit credential-less system actors.
- Platform administrators must enroll TOTP and use recovery codes; sensitive platform actions require a fresh MFA-authenticated session.
- R2 cleanup is private-prefix-only, paginated, grace-period protected and lease guarded. Never run destructive cleanup against Production as a test.

See `docs/remediation/POST_PR15_RELEASE_REMEDIATION_2026-12-02.md` for the authoritative post-PR #15 candidate report, `docs/remediation/AUDIT_BASELINE_2026-12-03.md` for the audited master baseline, `docs/remediation/USER_APPLICATION_ACCEPTANCE_CHECKLIST_POST_PR13.md` for user-run cases, and `docs/remediation/OWNER_EVIDENCE_TEMPLATE_POST_PR13.md` for governance/provider evidence. Historical reports remain preserved. The current classification is **READY FOR INDEPENDENT REVIEW — NOT READY FOR PRODUCTION**.
