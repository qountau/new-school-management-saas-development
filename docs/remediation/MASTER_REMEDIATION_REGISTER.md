# ShuleDesk Master Remediation Register

**Authoritative task register**
**Established:** 2026-12-02
**Verified baseline:** `a2a2ae56a73c5c64cd525eaa0c6bd7550dd37e57` (`origin/master`, merged PR #20)
**Working branch:** `arena/3d0426f8-new-school-management-saas-dev`
**Release state:** `REMEDIATION INCOMPLETE — ISSUES REMAIN`

This register governs the current engineering program. Older dated registers remain historical evidence and must not be used as the current status source. Existing implementations and earlier green runs are inputs to re-verification, not automatic completion under the current acceptance standard.

## Status contract

Only these statuses are used: `NOT STARTED`, `INVESTIGATING`, `ROOT CAUSE CONFIRMED`, `IMPLEMENTING`, `IMPLEMENTED — NOT VERIFIED`, `VERIFICATION FAILED`, `BLOCKED — EXTERNAL ACCESS REQUIRED`, and `VERIFIED COMPLETE`.

An issue reaches `VERIFIED COMPLETE` only after focused regression, relevant integration/regression testing, security and side-effect review, durable evidence, and register updates. External Production/provider/governance acceptance is tracked separately and never inferred from repository tests.

## Baseline facts

- `origin/master` is `a2a2ae56a73c5c64cd525eaa0c6bd7550dd37e57`; the assigned branch was fast-forwarded to it before this cycle. No branch switch, master write, force push, deployment, Production operation, or provider setting change occurred.
- PR #19 was externally merged as `6e35e243f4daf0be7b0a05b70ab89d245a5a6e03` despite its incomplete/draft warning and failing exact-head checks. Commit `60104d9` was then pushed to master; workflow `47126931939` failed Quality and Database/identity. This chronology is release-control evidence, not acceptance.
- Historical master `f8099de25f3453380251e6ecfd1b8df712521c02` (PR #16) contained 58 migrations. PR #17 merged migrations 59–60 as current master `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`.
- PR #17 was merged by another actor without a submitted GitHub review despite its `DO NOT MERGE` classification. Exact candidate run `47091584638` passed all six mandatory jobs.
- GitHub rulesets API returned `[]`. Classic branch-protection inspection returned HTTP 403, so the repository evidence does not prove enforced protection. Owner governance action remains separate.
- PR #18 merged migration 61 and OWNER-001/OWNER-002 as current master `0d000ec125c097ae09a98ca414f443f57667a754`; candidate runs `47098618985` and `47099105835` passed, but no formal review was submitted.
- Audited baseline `a2a2ae5` contains 64 immutable migrations, including merged migrations 62–64. This branch adds forward-only migration 65 for explicit SMS provider-acceptance semantics; migrations 1–64 remain unmodified.
- PR #20 merged as `a2a2ae5` without submitted review despite its draft warning. Post-merge workflow `47140478144` passed all mandatory jobs; governance remains owner-controlled.
- Better Auth dependency is `1.7.29`; Node is pinned to `22.x` in `package.json` and CI.

## Sequential issue register

| Seq. | ID | Priority | Scope / confirmed condition | Current status | Required verification and remaining dependency |
|---:|---|---|---|---|---|
| 0 | BASE-001 | P0 | Current master, architecture, migration inventory and active records | VERIFIED COMPLETE | Baseline `a2a2ae5`, merged PR #20, 64 immutable migrations, and passed post-merge run `47140478144` reconciled; older failed evidence retained |
| 1 | OWNER-001 | P0 | Minimum-data owner identity boundary | VERIFIED COMPLETE | Preserve migration 61 and rerun restricted-login, rollback and identity-path evidence |
| 2 | OWNER-002 | P0 | Atomic, idempotent and recoverable school provisioning | VERIFIED COMPLETE | Preserve migration 61; rerun parallel convergence and activation recovery evidence |
| 3 | AUTH-001 | P0 | Authentication target/readiness contract (historical predecessor to AUTH-004A) | VERIFIED COMPLETE | Prior code evidence retained; Production state remains owner-controlled |
| 4 | AUTH-002 | P0 | Better Auth 1.7.29 schema contract | VERIFIED COMPLETE | Migration 59 and adapter-derived schema contract preserved |
| 5 | AUTH-003 | P0 | Dedicated Better Auth role isolation | VERIFIED COMPLETE | Migration 60 and exact privileged-function allowlist preserved |
| 6 | AUTH-004A | P0 | Production Better Auth target/schema/login mismatch diagnosis | BLOCKED — EXTERNAL ACCESS REQUIRED | Code diagnostics and owner preflight passed run `47105086207`; actual Production target, migrations and login require owner evidence |
| 7 | AUTH-004 | P0 | Registration, verification, recovery and activation lifecycle | VERIFIED COMPLETE | Mailed verification, unverified denial, token expiry/single-use, session revocation, MFA regression and full run `47105785377` passed |
| 8 | DB-001 | P0 | Database login and role contract | IMPLEMENTED — NOT VERIFIED | Read-only `runtime:preflight` distinguishes missing role/membership, inheritance, elevation and unrelated memberships; exact-head CI and owner Neon evidence pending |
| 9 | DB-002 | P0 | SECURITY DEFINER ownership, grants and safe search paths | VERIFIED COMPLETE | Migration 62 explicit maintenance/SMS/settlement allowlists passed fresh/upgrade, RLS audit and cross-role denials in `47134256727` |
| 10 | DB-003 | P0 | Restricted worker database execution | VERIFIED COMPLETE | Fake UUID removed; short role transactions and actual RPC/cross-table denial tests passed run `47134256727` |
| 11 | AUTH-005 | P0 | Authoritative recent MFA/session assurance | VERIFIED COMPLETE | Migration 63 binds TOTP/recovery completion to the resulting session; password freshness/enrollment alone denied; run `47138348097` passed |
| 12 | TENANT-001 | P0 | Trusted school context | VERIFIED COMPLETE | Existing forged selector/context negatives and exact-head DB/browser suites passed `47138348097` |
| 13 | TENANT-002 | P0 | RLS coverage and policy correctness | VERIFIED COMPLETE | Static catalog audit plus non-superuser behavior suites passed `47138348097` |
| 14 | TENANT-003 | P0 | Adversarial cross-school operations | VERIFIED COMPLETE | Existing cross-school CRUD/file/finance and pooled concurrency regression passed `47138348097` |
| 15 | TENANT-004 | P0 | Guardian/student access and immediate revocation | VERIFIED COMPLETE | Linked/unlinked/revoked portal RLS and role-browser regression passed `47138348097` |
| 16 | AUTHZ-001 | P0 | Role and method-level permission consistency | IMPLEMENTED — NOT VERIFIED | Behavioral policy tests now prove exact permission and pre-DB denial; existing linked/revoked/cross-school DB/browser suites require exact-head rerun |
| 17 | AUTHZ-002 | P0 | Platform administration authorization | NOT STARTED | Genuine MFA plus function/action audit |
| 18 | FIN-001 | P0 | Provider-authoritative payment verification | VERIFIED COMPLETE | Exact provider identity/amount/currency/reference and malformed-response suites passed `47138348097` |
| 19 | FIN-002 | P0 | Financial concurrency and immutable evidence | VERIFIED COMPLETE | Parallel settlement, idempotency, allocation, reversal and unmatched-evidence DB suites passed `47138348097` |
| 20 | WORK-001 | P0 | Worker identity, authentication, schedules and budgets | IMPLEMENTED — NOT VERIFIED | SMS daily fallback moved after invoice/reminder enqueueing with ≤15-minute scheduled delay; Vercel plan/execution remains owner-controlled |
| 21 | WORK-002 | P1 | Queue claims, crash recovery and ambiguous outcomes | VERIFIED COMPLETE | Migration 64 claim tokens, delivery-start boundary, stale-owner denial and ambiguous crash recovery passed `47138348097` |
| 22 | MAIL-001 | P1 | Mandatory SMTP encryption and certificate verification | VERIFIED COMPLETE | STARTTLS success, no-STARTTLS and invalid-cert rejection, bounded timeouts and transport cleanup passed `47138348097` |
| 23 | MAIL-002 | P1 | Truthful email lifecycle and recovery | BLOCKED — EXTERNAL ACCESS REQUIRED | Code distinguishes submission failure and lifecycle state; real recipient delivery requires owner/provider evidence |
| 24 | SMS-001 | P1 | Truthful Beem configuration and health | VERIFIED COMPLETE | Credentials, sender validity, dispatch toggle and configured-unverified states are distinct; run `47138348097` passed |
| 25 | SMS-002 | P1 | Bounded duplicate-safe SMS execution | IMPLEMENTED — NOT VERIFIED | Provider and reporting error boundaries separated; 2xx requires request ID; 5xx/timeout/malformed responses ambiguous; migration 65 records provider acceptance distinctly; exact-head DB/CI pending |
| 26 | HEALTH-001 | P1 | Accurate sanitized service readiness | VERIFIED COMPLETE | Health reports configuration/enabled/unverified states without provider-success claims or secrets; run `47138348097` passed |
| 27 | R2-001 | P1 | Tenant-safe private file authorization | VERIFIED COMPLETE | Production HTTP endpoints fail closed; private tenant/key/presign/tamper/storage suites passed `47138348097` |
| 28 | R2-002 | P1 | Storage retry, deletion and cleanup lifecycle | VERIFIED COMPLETE | Reference/race/recovery/dry-run/retry/restricted-worker suites passed `47138348097`; live R2 remains external |
| 29 | ACAD-001 | P1 | Academic workflow invariants | NOT STARTED | Concurrent workflow and invalid-transition suites |
| 30 | PERF-001 | P1 | Measured query and database performance | NOT STARTED | Plans, pooling and realistic measurements |
| 31 | PERF-002 | P2 | Tenant-safe pagination and bounded exports | NOT STARTED | Bounds, formula safety and isolation |
| 32 | RUNTIME-001 | P1 | Node runtime alignment | NOT STARTED | Repository/CI/effective Vercel contract |
| 33 | RUNTIME-002 | P1 | Certificate-verified PostgreSQL TLS | NOT STARTED | verify-full source tests and owner verification |
| 34 | SEC-001 | P0 | Complete application security review | NOT STARTED | Negative reproduction and correction for every confirmed issue |
| 35 | GOV-001 | P1 | Enforced branch protection and independent review | BLOCKED — EXTERNAL ACCESS REQUIRED | Owner settings and bypass evidence |
| 36 | DOC-001 | P1 | Current documentation and exact evidence | IMPLEMENTING | Baseline/PR #20/migration 65 chronology reconciled; exact-head evidence and new PR remain pending |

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