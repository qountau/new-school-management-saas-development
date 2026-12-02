# Final engineering remediation audit — 2026-12-02

## Decision

**READY AFTER OWNER ACTIONS**

Repository-remediable findings are corrected and validated against disposable PostgreSQL 16 and controlled test doubles. This decision does not assert Production or external-provider acceptance. The owner-controlled actions below remain release gates.

## Evidence boundary

- Baseline: exact merged `master` commit `8d7b55988efc975bbd9b8b2199be96efa967b4c4`.
- Delivery: PR #7, targeting `master`, intentionally unmerged.
- No Production database, deployment, payment, message, R2 object, customer data, provider configuration, secret, or repository governance was changed.
- Canonical architecture remains Next.js App Router, React/TypeScript, Neon PostgreSQL, self-managed Better Auth, SQL/Kysely DAL, private Cloudflare R2, AzamPay, Beem, SMTP, Vercel and GitHub Actions.

## Implemented corrections

1. **ONB-001:** shared fail-closed application policy now protects both onboarding page and action; authoritative SQL remains unchanged and independently enforced.
2. **JOIN-001 / STAFF-001:** generic joining is staff-only and pending. Canonical roles are used, guardian onboarding stays student-specific, UUID responses are handled correctly, and a forward-only migration replaces legacy membership logic with `school_memberships` and `membership_roles`. Review uses row locks, `members.manage`, anti-escalation, rejection reasons, audit and canonical grants.
3. **AUTH-CLAIM-001:** guardian claims validate and hash tokens, catch only database execution, map failures to safe messages and redirect outside the catch. Duplicate claim-action logic was removed.
4. **PERM-001:** TypeScript catalogue now exactly mirrors the 30 database permission keys and nine canonical role templates.
5. **DEBUG-001 / DEBUG-002:** the production debug route was removed; staff-request page and actions require `members.manage`, with independent SQL enforcement.
6. **Prior issue groups:** authentication, storage, finance, RLS, operations, scheduler and security suites were rerun rather than accepted from narrative reports.

## Verification

Successful local evidence:

- TypeScript and ESLint: passed.
- Unit: **200/200**.
- PostgreSQL integration/RLS/finance: **181/181**.
- Better Auth: **10/10** with restricted auth login.
- Private-storage lifecycle: **9/9** with controlled local S3 double.
- Fresh database: **55/55 migrations**; no `school_members` relation or effective function reference.
- Upgrade/rerun: **39 prerequisite/base + 16 upgrade**, canonical contract and idempotent rerun passed.
- RLS runtime check: passed; static audit reviewed **241 source files**, **420 SQL operations**, **25 dynamic paths** and **12 role-switch paths**.
- Production build: passed; `/debug` absent from route output.
- Dependency audit: zero vulnerabilities at the configured high threshold.
- Exact-source hosted CI run `46943382860` passed every configured gate at implementation commit `fe4ec79`, including fresh/upgrade migrations, auth, DB, storage, RLS, secret/dependency scans, production build and Chromium **3/3** (unauthenticated denial, owner persistence and guardian claim navigation).

Configuration-related first attempts without required environment variables failed closed (`DATABASE_URL`, `AUTH_DATABASE_URL`, `DB_APP_ROLE`, `APP_URL`); reruns with controlled non-secret disposable settings passed. These were harness configuration failures, not hidden as successful tests.

## Owner actions — release gates

1. **Neon:** approve backup/change window; verify project, branch, endpoint, database and approved target fingerprint; apply 55 migrations with the migration identity; prove separate restricted app/auth roles, preflight, health, RLS fingerprint and cross-tenant negatives.
2. **Vercel:** verify project/team ownership, exact commit, Preview/Production variable names and scopes, Node 22, deployment protection, alias/TLS, sanitized health/logs and rollback.
3. **SMTP/auth:** prove SPF/DKIM/DMARC and real verification, recovery, activation, session, TOTP and recovery-code journeys in approved Preview.
4. **Cloudflare R2:** use a private non-Production bucket and bucket-scoped token; prove exact-origin CORS, checksum/size rejection, tenant isolation, delete retry and zero-mutation dry run.
5. **AzamPay/Beem:** perform explicitly approved sandbox payment/reconciliation and messaging acceptance with exact amount/currency/reference, idempotency, retry and failure evidence. Do not infer acceptance from doubles.
6. **Schedulers:** configure matching GitHub/Vercel secrets, run approved repeated schedules, and prove overlap, timeout, missed-run and alert behavior.
7. **Browser acceptance:** repeat representative owner, administrator, headmaster, teacher, accountant, receptionist and guardian workflows against provider-backed Preview, including forbidden and cross-tenant paths.
8. **Governance:** require the exact CI check and independent approval on `master`; prevent direct pushes, force pushes and deletion except documented emergency policy.

## Traceability and limitations

The authoritative per-finding root cause, files, tests, evidence and status are in `MASTER_ISSUE_REGISTER_2026-12-02.md` and `ISSUE_TEST_TRACEABILITY_MATRIX_2026-12-02.md`. Architecture is in `ARCHITECTURE_AND_DEPENDENCY_MAP.md`. External work remains `BLOCKED — OWNER ACTION REQUIRED`; it is not marked resolved by unit tests, doubles, builds or deployment metadata.
