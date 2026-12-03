# ShuleDesk Master Remediation Register

**Authoritative task register**
**Established:** 2026-12-02
**Verified baseline:** `43f50af5a8704c9d8730f86dcdf3180bb40b9f47` (`origin/master`, PR #17 merge)
**Working branch:** `arena/3d0426f8-new-school-management-saas-dev`
**Release state:** `REMEDIATION INCOMPLETE — ISSUES REMAIN`

This register governs the current engineering program. Older dated registers remain historical evidence and must not be used as the current status source. Existing implementations and earlier green runs are inputs to re-verification, not automatic completion under the current acceptance standard.

## Status contract

Only these statuses are used: `NOT STARTED`, `INVESTIGATING`, `ROOT CAUSE CONFIRMED`, `IMPLEMENTING`, `IMPLEMENTED — NOT VERIFIED`, `VERIFICATION FAILED`, `BLOCKED — EXTERNAL ACCESS REQUIRED`, and `VERIFIED COMPLETE`.

An issue reaches `VERIFIED COMPLETE` only after focused regression, relevant integration/regression testing, security and side-effect review, durable evidence, and register updates. External Production/provider/governance acceptance is tracked separately and never inferred from repository tests.

## Baseline facts

- `origin/master` is `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`; the user-supplied SHA is therefore current, not stale.
- The working branch was fast-forwarded to that commit before this program began. No branch switch, force push, deployment, Production operation, or provider setting change occurred.
- Historical master `f8099de25f3453380251e6ecfd1b8df712521c02` (PR #16) contained 58 migrations. PR #17 merged migrations 59–60 as current master `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`.
- PR #17 was merged by another actor without a submitted GitHub review despite its `DO NOT MERGE` classification. Exact candidate run `47091584638` passed all six mandatory jobs.
- GitHub rulesets API returned `[]`. Classic branch-protection inspection returned HTTP 403, so the repository evidence does not prove enforced protection. Owner governance action remains separate.
- Current master contains 60 immutable migration files. Any new database change starts at migration 61; migrations 1–60 must not be edited.
- Better Auth dependency is `1.7.29`; Node is pinned to `22.x` in `package.json` and CI.

## Sequential issue register

| Seq. | ID | Priority | Scope / confirmed condition | Current status | Required verification and remaining dependency |
|---:|---|---|---|---|---|
| 0 | BASE-001 | P0 | Current baseline, 60-migration inventory and architecture reconciliation | VERIFIED COMPLETE | Current master `43f50af5`, PR #17/run `47091584638`, unreviewed merge chronology and preserved `f8099de` history reconciled |
| 1 | OWNER-001 | P0 | Owner provisioning queried `auth.users` through the intentionally restricted Better Auth role | VERIFIED COMPLETE | Migration 61 minimum-data platform boundary; direct restricted-role denial and exact-head run `47098618985` passed |
| 2 | OWNER-002 | P0 | Identity creation/email preceded school transaction, permitting orphan identity/message and unsafe retries | VERIFIED COMPLETE | Atomic request, parallel PostgreSQL convergence, durable delivery outcomes/reconciliation and exact-head run `47098618985` passed |
| 3 | AUTH-001 | P0 | Better Auth deployed target/schema mismatch; repository already contains six required tables, so duplicate schema creation is prohibited | VERIFIED COMPLETE | Code-level target/table/role/readiness contract passed local unit tests and exact-head disposable PostgreSQL run `47085484737`; Production migration/credentials/health remain a separately blocked owner operation |
| 2 | AUTH-002 | P0 | Better Auth 1.7.29 schema compatibility: columns, types, nullability, keys, unique indexes and foreign keys | VERIFIED COMPLETE | Migration 59 and dynamic adapter-metadata contract passed fresh/upgrade PostgreSQL, lifecycle, full CI and browser run `47086304289` |
| 3 | AUTH-003 | P0 | Authentication database role isolation and inability to access business data | VERIFIED COMPLETE | Migration 60 and catalog-wide relation/sequence/schema/function allowlist passed fresh/upgrade PostgreSQL and full exact-head run `47091022176` |
| 4 | AUTH-004 | P0 | Registration, verification, recovery and reset delivery semantics | INVESTIGATING | Inspect Better Auth/mail flows and existing HTTP/lifecycle tests; real SMTP acceptance remains owner-controlled |
| 5 | AUTH-005 | P0 | Sessions, expiry/revocation, lockout, MFA and TOTP replay prevention | NOT STARTED | Lifecycle/browser/database tests; authenticator acceptance remains owner-controlled |
| 6 | TENANT-001 | P0 | Effective school identity must derive from authenticated server context | NOT STARTED | Route/action/DAL inventory and forged identifier/cookie negatives |
| 7 | TENANT-002 | P0 | RLS coverage and ownership/BYPASSRLS posture for every school-owned table | NOT STARTED | Catalog-driven policy/role audit and restricted-role behavior tests |
| 8 | TENANT-003 | P0 | Cross-school read, insert, update, delete, export, finance, file, API, action and worker protection | NOT STARTED | Two-school adversarial PostgreSQL/browser tests, including concurrent pooled requests |
| 9 | TENANT-004 | P0 | Guardian/student isolation and immediate revocation | NOT STARTED | Linked/unlinked/cross-school/revoked application and database tests |
| 10 | AUTHZ-001 | P0 | Canonical permissions, role delegation and forged-role escalation | NOT STARTED | Catalogue, action and restricted-function malicious tests |
| 11 | AUTHZ-002 | P0 | Platform administration separation, MFA and genuine fresh reauthentication | NOT STARTED | Platform browser/API/database negatives and audit evidence |
| 12 | DB-001 | P0 | Least privilege for `authenticated`, `better_auth_runtime`, `settlement_service`, `maintenance_service` | NOT STARTED | Catalog assertions and restricted-login allow/deny tests |
| 13 | DB-002 | P0 | SECURITY DEFINER ownership, search path, grants, argument binding and tenant checks | NOT STARTED | Complete function inventory and invocation negatives |
| 14 | FIN-001 | P0 | Provider-authoritative payment verification, exact identity/amount/currency and immutable reversals | NOT STARTED | Existing AzamPay hardening must be revalidated with finance/database/browser suites |
| 15 | FIN-002 | P0 | Financial idempotency, callback duplication, allocation and settlement concurrency | NOT STARTED | Deterministic parallel PostgreSQL tests and duplicate/late callback cases |
| 16 | WORK-001 | P0 | Worker authentication, schedules, role usage, budgets and overlap prevention | NOT STARTED | Route/workflow inventory plus unauthorized/overlap tests |
| 17 | WORK-002 | P1 | Queue claims, leases, bounded retries, crash recovery, fairness and ambiguous outcomes | NOT STARTED | Concurrent/crash/retry/idempotency behavior tests |
| 18 | MAIL-001 | P1 | SMTP validation, secure transport, timeouts, truthful delivery and redaction | NOT STARTED | Config/unit/auth delivery tests; real mailbox evidence owner-controlled |
| 19 | SMS-001 | P1 | Beem key/secret fallback/sender/toggle validation | NOT STARTED | Focused configuration tests; live provider credentials owner-controlled |
| 20 | SMS-002 | P1 | SMS submission versus delivery, duplicate-send safety, privacy, quota and school ownership | NOT STARTED | Mock provider plus disposable PostgreSQL queue tests; live delivery owner-controlled |
| 21 | HEALTH-001 | P1 | Health currently checks only `BEEM_API_KEY` + `BEEM_SECRET_KEY`, omits sender/fallback/toggle, and can overstate SMS readiness | NOT STARTED | Sanitized health contract tests distinguishing configured, enabled and externally verified states |
| 22 | R2-001 | P1 | Private file ownership, upload/download validation and signed URL boundaries | NOT STARTED | Storage/API/browser cross-school and tampering tests |
| 23 | R2-002 | P1 | Deletion/cleanup retry, race, reference and audit lifecycle | NOT STARTED | Disposable S3 double + PostgreSQL concurrency/lifecycle tests; real R2 owner-controlled |
| 24 | ACAD-001 | P1 | Academic/student/staff invariants and preservation of migrations 57/58 concurrency controls | NOT STARTED | Existing focused PostgreSQL suite plus broader workflow regression |
| 25 | PERF-001 | P1 | Query plans, indexes, pooling, transaction duration and bounded workers | NOT STARTED | Measured plans/benchmarks for confirmed changes; no unsupported capacity claim |
| 26 | PERF-002 | P2 | Tenant-safe pagination/caching and bounded exports/reports | NOT STARTED | Query/action inventory and isolation-aware tests |
| 27 | RUNTIME-001 | P1 | Node/CI/Vercel runtime consistency | NOT STARTED | Repository contract plus owner-controlled observed Vercel runtime |
| 28 | RUNTIME-002 | P1 | PostgreSQL TLS, direct migration connection and serverless pool contract | NOT STARTED | Source/config tests; Neon certificate evidence owner-controlled |
| 29 | SEC-001 | P0 | Full API/action attack-surface review | NOT STARTED | Injection, BOLA/BFLA, XSS, CSRF, redirect, SSRF, upload, CSV, session and leakage tests |
| 30 | GOV-001 | P1 | Enforced branch protection and independent review are not evidenced; rulesets are empty and API protection lookup is inconclusive | BLOCKED — EXTERNAL ACCESS REQUIRED | Owner must enforce PR/review/check/conversation/force-push/deletion controls and provide negative bypass evidence |
| 31 | DOC-001 | P1 | Current traceability, progress, preservation, decisions and final verification | IMPLEMENTING | Permanent files established; remains open until every issue and final exact-head evidence are reconciled |

## Historical issue retention

The permanent dated register `MASTER_ISSUE_REGISTER_2026-12-02.md` retains prior IDs including PAY-001–PAY-004, TT-001, TERM-001, DB-TEST-001, SUP-001/SUP-002, GOV-002 and QA-002. They are not erased. Their implementations and run links must be re-used as evidence only after the corresponding current issue is re-verified.

## Completed issue — AUTH-001

### Root cause

The reported live runtime cannot find one or more Better Auth tables while this repository already defines `better_auth.user`, `session`, `account`, `verification`, `twoFactor`, and `rateLimit`. The repository defect class is target/migration/login/privilege misalignment, not absent migration source. Creating duplicate tables would hide rather than resolve that boundary.

### Existing implementation verified

- `src/lib/database-target.ts` compares normalized endpoint, port and database and supports an owner-approved non-secret fingerprint.
- `src/lib/auth-db-readiness.ts` and `scripts/auth-db-preflight.mts` fail closed for wrong database, shared login, unexpected/indirect/elevated/inherited auth role, missing schema/tables/core columns and insufficient CRUD privileges.
- `src/db/auth.ts` requires a dedicated expected auth login in production.
- Health output exposes only stable categories; raw errors and connection values are suppressed.
- The installed Better Auth adapter executes against the migrated schema through the dedicated login, and that login is denied unrelated business tables/roles.

### Verification

- Local `npm run typecheck` and `npm run lint`: passed.
- Local corrected `npm test`: 218 passed, 0 failed, 0 skipped, including target and readiness negatives.
- Exact head `ed52438eab2e983749a0588b24d8fcb6125fc7bd`, workflow `47085484737`: all required jobs passed. The Database and identity job performed fresh migration, fingerprint generation, isolated-login preflight, migration upgrade checks, restricted PostgreSQL suites, Better Auth adapter lifecycle/schema tests and storage tests.
- Production browser acceptance, security/RLS, production build and required-check aggregation also passed.

### External boundary

The repository cannot prove which Neon target the deployed service uses or apply migrations/change credentials there. The owner must compare the effective application/auth endpoints to the approved fingerprint, run the read-only preflight with the intended direct `better_auth_runtime` login, apply approved migrations through the direct migration URL if needed, and confirm sanitized health. This external operation remains `BLOCKED — EXTERNAL ACCESS REQUIRED` and does not invalidate the verified code-level correction.

## Current issue — AUTH-002

### Root cause confirmed

The installed Better Auth 1.7.29 model marks `twoFactor.secret` as indexed. The migrated schema had indexes for session/account user IDs, verification identifier, two-factor user ID and all unique model fields, but omitted the secret index. The existing adapter-contract test checked fields/types/required nullability, primary keys and only three hard-coded unique keys; it did not evaluate all `unique`, `index` or `references` metadata, so the drift was not detected.

### Implementation

- Migration 59 adds the missing index without changing or duplicating Better Auth tables.
- `tests/auth/better-auth-schema.test.mjs` now derives every required unique/index/FK assertion from the installed adapter metadata, checks valid ready non-partial leading-column indexes, checks single-column uniqueness where declared, and checks FK targets/on-delete behavior where declared.

### Verification

Exact head `4d2f5cb` passed workflow `47086304289`: fresh and upgrade migration paths, migration integrity, dynamic schema/index/FK contract, dedicated-role adapter lifecycle, all database/auth/storage suites, 218 unit tests, production build, security/RLS audit and 24 Chromium cases. AUTH-002 is `VERIFIED COMPLETE`.

## Current issue — AUTH-003

### Root cause confirmed

The dedicated role is `LOGIN`, `NOINHERIT`, non-admin, non-BYPASSRLS and membership-free, with no direct business relation or sequence privileges. Catalog diagnostics from run `47090592721` nevertheless proved it inherited `PUBLIC` execution on 19 unrelated public SECURITY DEFINER routines, including finance, reminder, gateway and audit entry points. Relying on each function's internal checks is not least privilege and leaves unnecessary privilege-escalation surface.

### Implementation

- Migration 60 enumerates every existing public SECURITY DEFINER routine by OID/regprocedure and revokes only the implicit `PUBLIC` execute path.
- Explicit grants to intended roles are preserved; non-definer pgcrypto functions needed by UUID defaults are untouched; trigger and owner-internal execution are unaffected.
- The catalog test requires zero business relation/sequence privileges, no schema creation, and exactly the explicit `sync_better_auth_identity` and `consume_totp_code` SECURITY DEFINER grants.

### Verification

Exact head `da78e50` passed workflow `47091022176`: migration 60 passed fresh and upgrade paths; the catalog test proved no business relation/sequence privileges, no schema creation and exactly two authorized SECURITY DEFINER routines; Better Auth lifecycle/schema, all database/auth/storage tests, 218 unit tests, security/RLS, build and 24 Chromium cases passed. AUTH-003 is `VERIFIED COMPLETE`.

## Current issue — OWNER-001 / OWNER-002

### Confirmed root causes

- `provisionOwnerAccount()` uses `authPool` to query `auth.users`, while AUTH-003 intentionally denies that role all business/auth compatibility relations. A platform-admin new-owner path therefore fails exactly where the security boundary is working correctly.
- `createSchoolAction()` creates the identity and sends activation before `platform_create_school`; school/audit failure can leave an orphan identity or a misleading delivered activation.
- The action has no durable idempotency key or delivery state, so timeout/retry/concurrent submissions can create inconsistent outcomes or duplicate activation attempts.

### Implemented and verified

Migration 61 provides a platform-admin-only atomic provisioning boundary that resolves only a UUID from legacy identity data, creates/reuses the Better Auth identity, creates the school/membership/subscription, updates owner contact, writes audit and stores an idempotent request in one transaction. Activation delivery occurs only after commit with durable pending/sending/sent/failed/ambiguous state. Ambiguous or interrupted attempts require evidence-based, audited reconciliation before retry. The Better Auth runtime role retains zero direct access to `auth.users`, provisioning records, and unrelated business data.

Tests cover new, legacy, and existing verified owners; no password-hash copy or automatic verification; rollback; exact replay; eight real parallel PostgreSQL requests; single delivery claims; ambiguous blocking; and reconciliation. Exact head `04e0615` passed workflow `47098618985`, including fresh and upgrade migrations, all database/identity/auth/storage suites, Quality, Security, build, 24 browser cases, Vercel, and Required checks. OWNER-001 and OWNER-002 are `VERIFIED COMPLETE`.

## Current issue — AUTH-004

Registration, verification, recovery/reset and activation behavior now proceeds to focused inspection and provider-mock verification. Authorized real SMTP delivery remains owner-controlled and will not be inferred from repository checks.