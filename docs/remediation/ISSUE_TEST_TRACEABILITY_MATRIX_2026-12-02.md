> **Current audit status — post-PR #15, 3 December 2026**
>
> Current audited `master` is `1691ebd494fe693115baa0613a2df9d2c4757861` (tree `d41fc96af20b3d06f19c601a6a567ca241b34052`), merge commit for PR #15. Candidate `e6263f3c2924bebcc5182918c2f03cc66379b5d1` passed all six mandatory jobs twice in runs `47063561435` and `47064001648`; post-merge master run `47065029004` passed all six jobs. PR #15 merged without a formal review despite its NOT READY / DO NOT MERGE warning. Historical PR #11–#14 evidence below remains chronology. Live master has 58 immutable migrations; this payment/E2E remediation adds no schema migration. QA-002, GOV-001/GOV-002, independent review and owner-controlled provider/Production gates remain open. Decision: **NOT READY FOR PRODUCTION**.

# Issue-to-test traceability matrix — 2026-12-02

Each issue section contains every mandatory field. `External verification` is independent of repository `Status`.

## AUTH-001
- **Priority:** P0
- **Finding:** Production previously reported a Better Auth schema mismatch for the six required models.
- **Reproduction:** Repository-side reproduction established that the migrated `rateLimit` model originally lacked the synthetic text `id` required by installed Better Auth 1.7.29. The refreshed Production deployment has only a successful Vercel commit status; no Production preflight, health response or runtime log is available, so the live failure cannot be reclassified as resolved.
- **Root cause:** Confirmed repository defect was an adapter/migration contract mismatch for `rateLimit.id`. Production may independently remain unmigrated, target the wrong Neon branch/database, use the wrong role or lack grants; no authorized evidence distinguishes those possibilities.
- **Impact:** Registration, login, sessions, recovery and MFA can fail at runtime. Treating deployment success as recovery would risk releasing an unusable authentication system.
- **Plan/implementation:** Preserve canonical forward migrations; use schema-qualified Better Auth 1.7.29, exact metadata tests, separate restricted auth login, approved target fingerprint, sanitized readiness and owner-run migration/preflight. No Production mutation is performed by repository automation.
- **Source files:** `src/lib/better-auth.ts`, `src/db/auth.ts`, `src/lib/auth-db-readiness.ts`, `scripts/auth-db-preflight.mts`, `src/app/api/health/route.ts`
- **Database changes:** `20261202000001_better_auth_identity.sql`, `20261202000004_better_auth_rate_limits.sql`, `20261202000006_auth_role_isolation_and_totp_replay.sql`, `20261202000009_cleanup_dry_run_and_auth_diagnostics.sql`
- **Test files/cases:** `tests/auth/better-auth-schema.test.mjs` — exact installed adapter model contract and unrelated-table denial; `tests/auth/better-auth-http.test.mjs` — verification/recovery/session/MFA lifecycle; `tests/db/better-auth.test.mjs` — role isolation, lifecycle and atomic replay denial; `tests/auth/health-route.test.mjs` — target/role fail-closed readiness.
- **Focused command:** Empty disposable PostgreSQL database → `npm run migrate`; configure isolated `better_auth_runtime` login; `npm run auth:preflight && npm run test:auth && npx tsx --test tests/db/better-auth.test.mjs && npm run test:migrations`.
- **Expected assertions:** 54 forward migrations apply; fingerprint/database/direct role/schema/tables/columns/CRUD pass; exact adapter schema matches; auth role cannot access unrelated data or assume privileged roles; full lifecycle succeeds and negative/replay cases fail; upgrade/idempotency converges.
- **Actual result at commit:** On refreshed master `65203407ad4fce896f361c4d947a88b842ce1a5b`, 54/54 fresh migrations applied, auth preflight passed, auth tests 7/7 passed, focused Better Auth DB tests 7/7 passed, and migration verification passed 39 base + 15 upgrade with zero on rerun. Exit code 0.
- **Regression/independent review:** Exact-master GitHub Actions run `46908763107`, job `143558112593`, passed all configured gates. Review confirmed no startup migration, owner runtime credential, weakened RLS, exposed target detail or ad hoc schema path was introduced.
- **External evidence:** Vercel reports deployment completed for exact master commit `6520340`, deployment `7ntavowdD3CEWuCpZBq8CR97nB4m`. Deployment status is not schema/runtime evidence.
- **Owner action:** In an approved restored/Preview Neon branch, verify project/branch/endpoint/database in Neon Console, take/verify backup, run canonical migration, configure the direct restricted auth login, generate/approve the target fingerprint, run preflight and lifecycle smoke tests, then repeat the migration/preflight/deploy/health/runtime-log check in Production under change approval. Record sanitized outputs and rollback evidence.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository and isolated integration work RESOLVED; live Production acceptance absent)

## AUTH-002
- **Priority:** P1
- **Finding:** Database-name equality alone cannot prove Neon target identity, and app/auth URLs must not share a login.
- **Reproduction/root cause:** PostgreSQL does not expose authoritative Neon project/branch metadata. Earlier readiness compared database names but did not independently enforce separate application/authentication session users.
- **Impact:** Same-name databases on another endpoint or a shared over-privileged login can produce a misleading all-clear and expand credential blast radius.
- **Implementation:** SHA-256 fingerprint over normalized endpoint/port/database; pooled/direct Neon host normalization; approved expected fingerprint; explicit partial status without it; direct non-admin auth-role checks; separate app/auth session-user denial in readiness and preflight. Runtime source never reads `DATABASE_URL_UNPOOLED`.
- **Source files:** `src/lib/database-target.ts`, `src/lib/auth-db-readiness.ts`, `scripts/auth-db-preflight.mts`, `src/db/auth.ts`, `src/app/api/health/route.ts`
- **Database changes:** None.
- **Test files/cases:** `tests/unit/database-target.test.mjs`; `tests/unit/auth-db-readiness.test.mjs` — `wrong database, shared login, restricted privileges and wrong role fail closed`; `tests/unit/environment-contract.test.mjs` — unpooled URL excluded from runtime; `tests/auth/health-route.test.mjs` target/role negatives.
- **Command:** `npm test`; verified isolated `npm run auth:preflight`; negative same-login preflight invocation; `npm run test:auth`; `npm run typecheck && npm run lint`.
- **Expected assertions:** Different endpoint/database/hash or same login fails without connection detail; absent expected fingerprint is partial; approved fingerprint plus separate restricted login passes; no runtime owner URL dependency.
- **Actual result:** At implementation commit `fb5126f`, 170/170 unit and 7/7 auth tests passed; typecheck/lint passed. Verified preflight passed. Same-login preflight exited nonzero with the stable category and emitted no URL, host or password.
- **Security/independent review:** Fingerprint excludes credentials/query values and is not represented as Neon control-plane proof. The new check compares actual database session users, not URL text alone.
- **External evidence:** Vercel environment inventory is unavailable. GitHub secret-name API returns 403; repository has no GitHub Environments. Authoritative Neon Console identity remains unavailable.
- **Owner action:** Compare project, branch, endpoint and database in Neon Console; compare only variable names/scopes in Vercel project and inherited/team settings; confirm separate Preview/Production credentials; store the approved fingerprint and run sanitized preflight/health without sharing values.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository implementation RESOLVED; authoritative environment identity absent)

## AUTH-003
- **Priority:** P1
- **Finding:** Dedicated auth role must have required access and no unrelated data access.
- **Root cause:** Role isolation requires grants plus negative evidence.
- **Source files:** `src/db/auth.ts`, `src/lib/better-auth.ts`
- **Database changes:** `20261202000006`
- **Implementation:** Dedicated direct login/pool, Better Auth-only table/RLS grants and two narrow function grants; preflight rejects indirect login, inheritance, memberships, superuser/create-role/create-DB/replication/bypass-RLS; role denied identity, migration, student and financial tables and cannot assume app/worker roles.
- **Test file:** `tests/db/better-auth.test.mjs`, `tests/auth/better-auth-schema.test.mjs`, `tests/unit/auth-db-readiness.test.mjs`
- **Test case:** `Better Auth login is non-admin, non-inheriting and has no role memberships`; `auth runtime role cannot read unrelated business or financial tables`; `indirect, privileged or inherited auth roles fail closed`
- **Assertion:** Runtime role has only safe attributes, required auth CRUD, no unrelated reads and no role escalation.
- **Command:** `npm test && npm run test:auth && npm run test:db && npm run auth:preflight`
- **Expected result:** 159 unit, 3 auth and 164 DB tests pass; verified preflight passes.
- **Actual result:** 159/159, 3/3 and 164/164 passed; verified preflight passed.
- **Regression tests:** Exact adapter schema/lifecycle and RLS suites.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Neon login/grants BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository); Neon role creation/attributes remain BLOCKED pending owner verification

## AUTH-004
- **Priority:** P1
- **Finding:** Email verification, recovery and owner activation are mandatory authentication capabilities; missing SMTP must not look release-ready. This is the permanent-ID equivalent of the current prompt's email-delivery `AUTH-003`.
- **Reproduction/root cause:** Vercel/team variable scopes and real SMTP are unavailable to this session. Repository health previously treated absent SMTP as a non-failing warning even though verified email is required.
- **Impact:** Users can create pending identities but cannot verify, recover credentials or activate owner access. Returning HTTP 200 health could permit deployment of unusable authentication.
- **Implementation:** Explicitly awaited verification delivery; non-enumerating duplicate/reset behavior; categorized configuration/transport failures; no admin fallback links; validated mail configuration; mandatory mail health failure; local SMTP transport integration; sender-domain acceptance runbook.
- **Source files:** `src/lib/auth.ts`, `src/lib/auth-registration.ts`, `src/lib/auth-errors.ts`, `src/lib/better-auth.ts`, `src/lib/mail.ts`, `src/lib/mail-config.ts`, `src/app/api/health/route.ts`, auth/platform actions.
- **Database changes:** None.
- **Test files/cases:** `tests/unit/auth-registration.test.mjs` duplicate/non-enumeration and delivery failures; `tests/unit/mail-config.test.mjs` missing/invalid/sanitized readiness; `tests/auth/mail-delivery.test.mjs` — `SMTP transport delivers a verification message without fallback output`; `tests/auth/health-route.test.mjs` — mandatory mail fail-closed; `tests/unit/auth-architecture.test.mjs` — no activation credential exposure.
- **Command:** `npm test && npm run test:auth && npm run typecheck && npm run lint`.
- **Expected assertions:** Missing/invalid mail yields sanitized 503 readiness; local authenticated SMTP receives exact message; duplicate/unknown outcomes do not enumerate; delivery errors remain explicit; no token/link fallback exists.
- **Actual result:** At implementation commit `9b2ac16`, unit 173/173 and auth 9/9 passed; typecheck and lint passed. The local SMTP fixture accepted a verification message through Nodemailer without logging its one-time URL.
- **Security/independent review:** Health returns categories only. SMTP credentials and message content are absent from readiness/log output. The integration fixture is not represented as external-provider acceptance.
- **External evidence:** Vercel SMTP variable names/scopes, provider account, sender-domain DNS and delivery to real mailboxes are unavailable.
- **Owner action:** Verify Preview/Production variable names/scopes without exposing values; verify provider sender identity plus SPF/DKIM/DMARC alignment; execute controlled Preview registration, known/unknown recovery and owner-activation delivery; inspect safe logs/spam/expiry/single-use; repeat approved Production smoke delivery.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/local SMTP integration RESOLVED; real provider/domain delivery absent)

## AUTH-005
- **Priority:** P1
- **Finding:** Full auth lifecycle/MFA integration coverage is incomplete.
- **Root cause:** Existing coverage combines adapter/DB/static tests but lacks complete HTTP/browser journeys.
- **Source files:** Auth routes/actions/services.
- **Database changes:** Better Auth migrations.
- **Implementation:** Real Better Auth HTTP handler suite exercises sign-up, verification enforcement, password reset, password sign-in, cookie session retrieval, TOTP setup/challenge, persistent replay denial, recovery-code challenge and single-use semantics against disposable PostgreSQL.
- **Test file:** `tests/auth/better-auth-http.test.mjs`, `tests/auth/better-auth-lifecycle.test.mjs`
- **Test case:** `HTTP auth lifecycle enforces verification, password recovery, sessions, TOTP replay denial and single-use recovery codes`; adapter lifecycle test.
- **Assertion:** Unverified/old-password/token-reuse/TOTP-replay/recovery-reuse paths fail; valid lifecycle and MFA paths succeed.
- **Command:** `npm run test:auth`
- **Expected result:** Four auth integration tests pass.
- **Actual result:** 4/4 passed against disposable PostgreSQL.
- **Regression tests:** Exact schema and role-isolation auth tests.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Browser/SMTP BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository HTTP/DB); hosted browser and real SMTP acceptance BLOCKED

## AUTH-006
- **Priority:** P1
- **Finding:** TOTP replay and server-side fresh-session authorization must hold.
- **Root cause:** Sensitive assurance spans Better Auth hook, persistent DB guard and context enforcement.
- **Source files:** `src/lib/better-auth.ts`, `src/lib/context.ts`, reauth actions.
- **Database changes:** `20261202000006`
- **Implementation:** Atomic persistent digest consumption, no trusted-device bypass, password-protected MFA disable and server-side fresh-session platform enforcement.
- **Test file:** `tests/db/better-auth.test.mjs`, `tests/auth/better-auth-http.test.mjs`, `tests/unit/auth-architecture.test.mjs`
- **Test case:** `TOTP replay consumption is persistent and atomic across connections`; `HTTP auth lifecycle enforces verification, recovery, sessions, TOTP replay, recovery-code reuse and protected MFA disable`; `platform MFA includes TOTP, recovery codes, lockout and no trusted-device bypass`
- **Assertion:** Exactly one concurrent/sign-in consumption succeeds; recovery codes are single-use; wrong-password disable fails and authenticated password disable succeeds; trusted device is disabled.
- **Command:** `npm run test:auth && npm run test:db && npm test`
- **Expected result:** 4 auth, 164 DB and 166 unit tests pass.
- **Actual result:** 4/4 auth, 164/164 DB and 166/166 unit tests passed across focused/regression runs.
- **Regression tests:** Auth architecture, role-isolation and HTTP lifecycle.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Browser authenticator BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository); hosted browser/authenticator acceptance BLOCKED

## STO-001
- **Priority:** P1
- **Finding:** R2 dry-run must perform zero persistent/destructive operations.
- **Root cause:** Earlier route shared mutation path with normal cleanup.
- **Source files:** `src/lib/storage/cleanup-runner.ts`, cleanup route/core.
- **Database changes:** `20261202000009` read-only peek function.
- **Implementation:** Dependency-separated read-only branch plus PostgreSQL `BEGIN READ ONLY` around every dry-run DB dependency; stable maintenance-only peek routine.
- **Test file:** `tests/unit/storage-cleanup-runner.test.mjs`, `tests/db/storage-cleanup.test.mjs`
- **Test case:** `dry-run performs no destructive or persistent write, even with retries and orphans`; `route executes every dry-run database dependency in a read-only transaction`; `cleanup dry-run database inspection is stable, maintenance-only and read-only compatible`
- **Assertion:** Lease/audit/claim/finalize/remove/cursor calls are zero; DB inspection cannot write and is unavailable to app/public roles.
- **Command:** `npm test && npm run test:db && npm run typecheck`
- **Expected result:** 167 unit and 165 DB tests pass; typecheck passes.
- **Actual result:** 167/167 unit and 165/165 DB tests passed; typecheck passed.
- **Regression tests:** Normal cleanup mutation/partial-failure/lease tests and entire DB suite.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Refreshed validation:** At implementation commit `862eaf9`, focused storage/config/cleanup unit tests passed 16/16; full unit passed 183/183; local S3 lifecycle passed 9/9; typecheck/lint passed. Configuration parser now rejects partial/malformed targets and health reports configured storage as unverified rather than accepted.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** No Cloudflare control-plane/bucket credentials are available. Non-Production private-bucket dry-run, pagination and zero-mutation evidence are absent.
- **Owner action:** Configure an approved private non-Production bucket and least-privilege token; run authenticated cleanup dry-run across representative referenced/orphan objects and multiple pages; prove no object, cursor, lease, audit or deletion-state mutation; retain sanitized timestamps/counts.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/emulator RESOLVED)

## STO-002
- **Priority:** P1
- **Finding:** Full R2 lifecycle needs concurrency/recovery evidence.
- **Root cause:** Cross-system DB/object operations can partially fail.
- **Source files:** `src/dal/files.ts`, `src/lib/storage/*`.
- **Database changes:** `20261202000007`, `000008`, `000009`.
- **Implementation:** Serialized quota reservations, idempotent concurrent confirmation, exact metadata checks, durable retry states, single-claim user deletion, worker cursor/leases and private signed access.
- **Test file:** `tests/storage/files-storage.test.mjs`, `tests/unit/storage-cleanup-runner.test.mjs`
- **Test case:** `approved upload is stored, verified and recorded` (two concurrent confirmations); `failed deletion is durably queued and a retry completes without duplicate effects`; cross-school, tampering, absent/wrong object and permission cases.
- **Assertion:** One file row per reservation; failed deletion is durable and retryable; completed/repeated request causes no extra DELETE; authorization and exact object constraints hold.
- **Command:** `npm run test:storage && npm run test:migrations && npm run test:db && npm test`
- **Expected result:** 9 storage, 165 DB and 167 unit tests pass; fresh upgrade applies 39 base + 15 upgrade and rerun applies zero.
- **Actual result:** 9/9 storage, 165/165 DB and 167/167 unit passed; migration upgrade 39 + 15 and idempotent rerun passed.
- **Regression tests:** Cleanup, RLS and full DB suites.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Refreshed validation:** At implementation commit `862eaf9`, focused storage/config/cleanup unit tests passed 16/16; full unit passed 183/183; local S3 lifecycle passed 9/9; typecheck/lint passed. Negative configuration tests cover absent, partial, malformed account/bucket and credential-bearing/malformed custom endpoints.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** No Cloudflare control-plane/bucket credentials are available. Real private-bucket token scope, CORS, checksum and lifecycle acceptance are absent.
- **Owner action:** In an approved non-Production Preview deployment, prove private/public-access settings, bucket-only token scope, exact-origin CORS, authorized upload/download bytes, cross-school/no-permission denial, checksum/size rejection, deletion retry/idempotency and cleanup behavior. Record non-secret evidence identified in `docs/R2-SETUP.md`.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/local S3 lifecycle RESOLVED)

## HEALTH-001
- **Priority:** P1
- **Finding:** Health must verify both pools/schema/role and sanitize output.
- **Root cause:** Earlier endpoint checked only app DB and leaked raw errors.
- **Source files:** health route, `auth-db-readiness.ts`.
- **Database changes:** None.
- **Implementation:** Sanitized mandatory/optional checks, both real pools, target fingerprint and direct least-privilege auth-role verification; no-store response and fail-closed HTTP status.
- **Test file:** `tests/auth/health-route.test.mjs`, `tests/unit/auth-db-readiness.test.mjs`
- **Test case:** `health route verifies both database pools and returns only sanitized readiness categories`; target mismatch and unexpected auth-role negative cases; `connection failures and public output never expose provider errors`.
- **Assertion:** Healthy/degraded response contains stable categories only; target/role mismatch returns 503 without URLs, credentials or raw errors.
- **Command:** `npm run test:auth && npm test`
- **Expected result:** 7 auth and 167 unit tests pass.
- **Actual result:** 7/7 auth and 167/167 unit tests passed.
- **Regression tests:** Exact schema, HTTP auth lifecycle and readiness unit suites.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Production health BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/disposable DB); Production health acceptance BLOCKED

## SEC-001
- **Priority:** P1
- **Finding:** Cross-cutting tenant/RLS/authorization regression audit.
- **Root cause:** Broad multi-tenant surface and many security-definer functions.
- **Source files:** DAL, context/permissions, migrations.
- **Database changes:** Existing RLS migrations.
- **Implementation:** RLS/application permission layers, restricted app role, explicit worker roles and hardened security-definer search paths/grants.
- **Test file:** `tests/db/security.test.mjs`, `tests/db/rls-hardening.test.mjs`, full DB suite.
- **Test case:** `School A user cannot insert into or modify School B`; suspended-school, parent, permission, platform and role-escalation negative suites.
- **Assertion:** Cross-tenant reads/writes and escalation denied; every app table operation remains valid under `authenticated`, never owner bypass.
- **Command:** `DB_APP_ROLE=authenticated npm run test:db && DB_APP_ROLE=authenticated npm run check:rls && DB_APP_ROLE=authenticated npm run audit:rls`
- **Expected result:** 165 DB tests pass; restricted role/policies pass; static SQL audit reports no owner-bypass dependency.
- **Actual result:** 165/165 passed; RLS check passed; 236 source files/421 SQL operations and 12 role-switch paths audited with no bypass dependency.
- **Regression tests:** Entire DB and static DAL SQL suite.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Refreshed validation:** At exact repository head `04eb76c`, focused tenant/RLS tests passed 48/48 and full DB passed 167/167 using `DB_APP_ROLE=authenticated`; `check:rls` passed; static audit covered 239 source files, 421 SQL operations, 25 dynamic paths and 12 role-switch paths with no owner-bypass dependency. No source gap was found, so no authorization or policy was weakened or changed.
- **Independent/security review:** Verified application-role execution, write-policy coverage, cross-tenant CRUD denial, unaffiliated/suspended access denial, composite tenant keys, document path scoping, parent-child boundaries, platform-admin exclusion from student/finance data, role escalation denial and finance immutability. Existing security-definer functions remain explicit reviewed boundaries.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Production database identity, migration set, role memberships/grants, RLS enable/force state and real negative behavior remain inaccessible.
- **Owner action:** On the approved Production target, record a sanitized target/migration fingerprint; verify the application connection is the non-owner runtime login; export non-secret role memberships/grants and RLS enable/force/policy inventory; run the approved read-only RLS check and controlled cross-tenant negative acceptance without exposing tenant data. Do not mutate Production without explicit approval.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/disposable DB RESOLVED)

## FIN-001
- **Priority:** P1
- **Finding:** Expected amounts must not be represented as provider evidence; review paths must remain isolated/audited.
- **Root cause:** Historical evidence lacked trustworthy provenance.
- **Source files:** unmatched DAL/pages/actions.
- **Database changes:** `20261202000003`, `000005`, `000008`.
- **Implementation:** Expected/provider split, explicit provenance, immutable observations/resolutions, separate school/platform workflows and settlement-service-only evidence recording.
- **Test file:** `tests/db/unmatched-payments.test.mjs`, `tests/db/platform-settlement.test.mjs`
- **Test case:** Wrong invoice/amount/currency/reuse rejection; `Rejects expected values that have no provider-confirmed provenance`; `finance users cannot forge provider evidence by directly updating review rows`; platform-only application.
- **Assertion:** Expected values never become evidence; app users cannot forge evidence; only provider-confirmed exact matching evidence applies once.
- **Command:** `DB_APP_ROLE=authenticated npm run test:db`
- **Expected result:** 167 DB tests pass.
- **Actual result:** Focused unmatched 10/10 and full DB 167/167 passed.
- **Regression tests:** Payment, platform-settlement, tenant-security and RLS suites.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Production migration/data BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/disposable DB); Production migration/provider data BLOCKED

## FIN-002
- **Priority:** P1
- **Finding:** Settlement/reconciliation/idempotency/financial integrity.
- **Root cause:** Provider callbacks and workers require exact verification and atomicity.
- **Source files:** `src/lib/payments/*`, payment/cron routes.
- **Database changes:** settlement/operational migrations through `20261202000005`.
- **Implementation:** Domain/order/value-bound single-use settlement tokens, isolated settlement role, exact amount/currency validation, idempotent payment/receipt/renewal, fair leased reconciliation and late-success review queue.
- **Test file:** `tests/db/online-payments.test.mjs`, `tests/db/platform-settlement.test.mjs`, `tests/db/fee-engine.test.mjs`, payment/reconciliation unit suites.
- **Test case:** Duplicate settlement idempotency; wrong amount/currency/domain; expired/reused token; late success; concurrent invoice sequence; reconciliation fairness/leases/backoff/outage tail.
- **Assertion:** No duplicate, cross-domain or unverified financial mutation; outages do not silently close paid orders.
- **Command:** `npx tsx --test tests/db/online-payments.test.mjs tests/db/platform-settlement.test.mjs tests/db/fee-engine.test.mjs` and payment/reconciliation unit tests.
- **Expected result:** Focused DB and unit suites pass.
- **Actual result:** 75/75 focused DB and 11/11 focused unit tests passed; full DB 167/167 passed under `authenticated`.
- **Regression tests:** Fee parity, billing cycles, installments, discounts, tenant/RLS and unmatched evidence suites.
- **CI run:** `46894492673` PASS.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** AzamPay sandbox/Production BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/disposable DB); AzamPay sandbox/Production acceptance BLOCKED

## OPS-001
- **Priority:** P1
- **Finding:** Runtime/provider environment names and deployment scopes must match the repository contract without legacy aliases creating false readiness.
- **Reproduction/root cause:** Active source, `.env.example`, Vercel, inherited/team variables and GitHub Actions are separate inventories. This integration cannot inspect Vercel settings and GitHub rejects secret-name listing with 403.
- **Impact:** Missing/misspelled values can disable authentication delivery, payments, storage or workers; stale values can mislead operators even when unused.
- **Implementation:** Canonical active keys, documented bounded worker settings, static runtime contract tests, CI obsolete-key scan, runtime exclusion of migration URL, explicit provider readiness categories. Corrected stale storage-test `AUTH_SECRET` reference to `BETTER_AUTH_SECRET`.
- **Source files:** `.env.example`, `tests/unit/environment-contract.test.mjs`, `tests/storage/files-storage.test.mjs`, `.github/workflows/ci.yml`, provider modules.
- **Database changes:** None.
- **Test cases:** `active runtime code contains no obsolete or misspelled environment keys`; `unpooled owner URL is never read by deployed runtime source`; `database, auth, provider and worker runtime contracts are documented`; existing insecure-fallback and sanitized-health cases.
- **Command:** `npm test && npm run typecheck && npm run lint && npm run test:auth`.
- **Expected assertions:** No active `AUTH_PROVIDER`, `AUTH_SECRET`, `CON_SECRET`, `SCHOOL_WEBHOOK_SECRRET` or `AZAMPAY_ENV`; canonical required names documented; migration owner URL absent from deployed source; health remains sanitized.
- **Actual result:** At implementation commit `fb5126f`, 170/170 unit and 7/7 auth tests passed; typecheck/lint passed.
- **Security/independent review:** No secret values were retrieved, printed or committed. No provider mode was switched and no stale external variable was deleted without scope/usage confirmation.
- **External evidence:** Vercel project/team variable names and scopes unavailable; GitHub Actions secret-name inventory denied with 403. No Production or provider call was made.
- **Owner action:** Export or screenshot variable *names and scopes only* for Preview and Production plus inherited/team settings; confirm canonical names, remove legacy keys only after a staged redeploy, and keep credentials distinct by environment. Never send values.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository contract RESOLVED; deployment inventory absent)

## PAY-001
- **Priority:** P1
- **Finding:** School gateway code used `AZAMPAY_ENVIRONMENT` but a prior deployment inventory showed `AZAMPAY_ENV`; absence silently selected sandbox.
- **Reproduction/root cause:** `toAzamPayConfig` mapped every value except exact `production`—including missing, typo or invalid values—to sandbox. School credentials actually come from encrypted tenant rows, while health incorrectly looked for unused project-level school credential variables.
- **Impact:** Enabled payment flows could call the wrong provider environment, fail unexpectedly or give operators misleading readiness. Production must never be selected implicitly.
- **Implementation:** Canonical explicit parser; missing/invalid mode fails gateway construction; enabled school payments fail health without canonical mode; disabled payments remain a warning; per-school encrypted credential boundary and platform `PLATFORM_AZAMPAY_*` boundary are documented separately; health never claims provider acceptance.
- **Source files:** `src/lib/payments/azampay/environment.ts`, `src/lib/payments/gateway.ts`, `src/lib/payments/azampay/config.ts`, `src/app/api/health/route.ts`, `.env.example`, `docs/payments/AZAMPAY_API_CONTRACT.md`
- **Database changes:** None.
- **Test files/cases:** `tests/unit/azampay-environment.test.mjs` explicit sandbox/production and typo/invalid negatives; `tests/unit/azampay-client.test.mjs` actual allowlist plus POST no-retry/timeout and GET one-retry behavior; `tests/auth/health-route.test.mjs` enabled-without-mode 503; `tests/db/online-payments.test.mjs` exact settlement/idempotency/late-success behavior.
- **Command:** Focused AzamPay unit tests; `npm test`; `npm run test:auth`; focused online-payments DB test; `npm run typecheck && npm run lint`.
- **Expected assertions:** Only explicit canonical modes pass; `AZAMPAY_ENV` does not; sandbox hosts are exact allowlist; production cannot be selected by fallback; POST is not retried; GET retries once; enabled missing mode returns sanitized 503; settlement safeguards remain intact.
- **Actual result:** At implementation commit `bd28343`, focused AzamPay 22/22, full unit 177/177, auth 10/10 and online-payments DB 8/8 passed; typecheck/lint passed after the environment parser type correction.
- **Security/independent review:** No environment was switched to Production, no provider request was made, credentials remain encrypted per school, platform credentials remain separate, and readiness reports `school_credentials_unverified` rather than success after local configuration.
- **External evidence:** Vercel variable names/scopes and real AzamPay sandbox behavior are unavailable.
- **Owner action:** Confirm `AZAMPAY_ENVIRONMENT=sandbox` by name/scope in Preview, remove `AZAMPAY_ENV` only after staged confirmation, use one approved pilot school, execute a real sandbox checkout/status poll, verify exact amount/currency/reference plus duplicate polling/idempotency, then leave Production disabled pending separate approval.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository behavior RESOLVED; provider sandbox acceptance absent)

## OPS-002
- **Priority:** P1
- **Finding:** Five-minute reconciliation exists in source but has no observed manual/scheduled execution or secret-scope evidence.
- **Reproduction/root cause:** `gh run list --workflow reconcile-payments.yml` returned no runs. GitHub secret-name listing returned 403. External schedule configuration and execution cannot be inferred from source.
- **Impact:** Browser-independent payment settlement may be delayed or never run; late success and provider outages may remain unresolved despite correct worker code.
- **Implementation:** Five-minute/manual workflow, authenticated HTTPS call, non-overlap concurrency group, bounded HTTP attempts/job timeout, validated tally and failure on errors; daily Vercel fallback; DB leases/fair claims/backoff/tail checks; sanitized worker logging; workflow/config regression tests; corrected schedule/default comments.
- **Source files:** `.github/workflows/reconcile-payments.yml`, `vercel.json`, `src/app/api/cron/platform-sync/route.ts`, `src/lib/payments/platform-reconcile-core.ts`, `.env.example`, `docs/operations/payment-reconciliation.md`
- **Database changes:** Existing reconciliation queue/lease migrations; no new migration.
- **Test files/cases:** `tests/unit/reconciliation-workflow.test.mjs` five-minute/auth/budget/concurrency and daily fallback; `tests/unit/platform-reconcile.test.mjs` exact provider evidence, bounds/backoff/redaction/safe errors; `tests/db/platform-settlement.test.mjs` fair claims, overlapping leases, outage, expiry, late success, permissions.
- **Command:** Focused workflow/reconciliation unit tests; focused platform-settlement DB test; `npm run typecheck && npm run lint && npm test`.
- **Expected assertions:** Schedule exactly five minutes; jobs do not overlap; endpoint uses secret; provider traffic bounded; errors surface; exact amount/currency/reference required; duplicate/overlap/outage/lease expiry/late-success policies hold; logs exclude raw errors.
- **Actual result:** At implementation commit `c267f61`, focused unit 14/14, platform settlement DB 34/34 and full unit 180/180 passed; typecheck/lint passed.
- **Security/independent review:** No workflow dispatch or provider call was made without approval. Retries are bounded; POST settlement remains DB-idempotent; logger emits only stable categories.
- **External evidence:** No workflow runs are visible. Secret names/scopes and notification settings are inaccessible.
- **Owner action:** Configure `RECONCILIATION_APP_URL` and matching `CRON_SECRET` by name in GitHub; select approved sandbox/Preview URL; manually dispatch; verify sanitized tally and database outcomes; observe repeated five-minute runs including an overlapping/timeout exercise; configure failed/missing-run alerting and retain evidence.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository worker/scheduler RESOLVED; observed execution absent)

## QA-001
- **Priority:** P1
- **Finding:** CI lacked a real browser boundary for redirects, login/session cookies, server actions and protected route rendering.
- **Root cause:** Existing HTTP/DB suites execute framework and auth logic without a browser runtime.
- **Implementation:** Playwright Chromium suite with disposable verified credential fixture, cleanup, real Next dev server, unauthenticated protected-route denial, UI login and session redirect. CI installs pinned Playwright Chromium and runs the suite against the migrated isolated-role database.
- **Source files:** `playwright.config.ts`, `tests/e2e/*`, `package.json`, `.github/workflows/ci.yml`.
- **Database changes:** None; setup creates and teardown removes controlled fixture records and restores registration setting.
- **Tests:** `tests/e2e/auth-feature.spec.ts`; existing `tests/auth/*` remains adjacent auth coverage.
- **Expected assertions:** Anonymous `/students` redirects to login without content; verified credentials establish browser session; user reaches onboarding; fixture cleanup restores state.
- **Actual result:** Exact-source hosted CI run `46931434585` at `ce25b3f` passed both Chromium journeys (2/2) against fresh migrated PostgreSQL; the same run passed all adjacent gates. Local browser execution is not claimed because `cdn.playwright.dev` is outside sandbox network access.
- **Security/independent review:** Fixed non-secret test credentials are test-only; no bypass route or Production dependency exists; the suite requires CI's fresh disposable database, restores the global registration setting, and service teardown discards fixture rows; trace/screenshot artifacts are ignored locally and retained for seven days only on failure.
- **External verification:** Hosted repository browser CI passed; provider-backed Preview browser evidence remains absent.
- **Owner action:** Repeat login/session/redirect acceptance against approved Preview with real SMTP verification flow and intended deployment protection.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (CI browser suite implemented; execution evidence absent)

## QA-002
- **Priority:** P1
- **Finding:** The merged suite had three Chromium smoke journeys, not the requested comprehensive role-aware workflow matrix.
- **Root cause:** Broad product behavior is strong at DB/service level, while browser coverage historically concentrated on anonymous denial, owner student persistence and guardian claim navigation.
- **Implementation:** Deterministic fixtures now include owner, school administrator, headmaster, academic officer, teacher, accountant, receptionist, guardian, linked student, platform administrator, joiner and rejected applicant. Browser cases cover staff request/deduplication/review, route denial, subscription checkout visibility, API authorization/ID/cross-tenant negatives, durable student/guardian persistence, and a maintained positive/negative direct-route matrix. Traces, screenshots, error context and JSON remain retained on failure.
- **Source files:** `tests/e2e/auth-feature.spec.ts`, `tests/e2e/role-authorization.spec.ts`, `tests/e2e/fixture.ts`, `tests/e2e/global-setup.mts`, `playwright.config.ts`, `.github/workflows/ci.yml`.
- **Database changes:** None; deterministic data is disposable test setup only.
- **Tests:** Eight Chromium journeys plus 20 role/route matrix rows; parent/student `/students` cases assert only the linked child and exclude the unrelated student; full DB/auth/storage suites remain adjacent defense-in-depth evidence.
- **Expected assertions:** Role-specific UI agrees with route/action/SQL authorization; staff and guardian state persists; unauthorized and cross-tenant checkout requests fail before provider calls; each exposed representative role has a positive and negative browser boundary.
- **Actual result:** Local unit discovery and static configuration checks pass; Chromium cannot be downloaded because `cdn.playwright.dev` is inaccessible from the sandbox. Hosted execution on the exact final candidate is required. Complete browser mutations for every academic, finance, attendance, exam, R2, communication, support and platform workflow are still absent, so QA-002 remains OPEN.
- **Security/independent review:** Fixtures use disposable identities and normal browser login; request paths do not inject sessions or weaken RLS. No live provider/customer data is used.
- **External verification:** Real SMTP/R2/AzamPay/Beem and Production acceptance remain absent.
- **Owner action:** Execute provider-backed Preview acceptance with representative roles after repository browser coverage is completed.
- **Status:** OPEN

## OPS-003
- **Priority:** P1
- **Finding:** Vercel access/runtime/deployment configuration cannot be accepted from a commit status or local build; several daily cron routes did not declare bounded Vercel duration.
- **Reproduction/root cause:** Source inspection found five of seven `vercel.json` cron routes lacked `maxDuration`; schedule comments for invoices/reminders were stale. The available integration exposes only a successful deployment status for old master `6520340`, not project settings, variable names/scopes, alias, protection, logs or health.
- **Impact:** Jobs could inherit unsuitable runtime limits; operators could trust incorrect schedule documentation; a successful build/deployment could mask broken identity/auth/provider/runtime configuration.
- **Implementation:** All seven cron routes explicitly use Node, force dynamic execution and a 60-second maximum; stale UTC/EAT comments corrected; static regression maps every configured cron to a present authenticated bounded route and locks CI/package Node major; owner acceptance runbook added.
- **Source files:** `vercel.json`, `package.json`, `.github/workflows/ci.yml`, `src/app/api/cron/*/route.ts`, `docs/operations/vercel-runtime.md`.
- **Database changes:** None.
- **Tests:** `tests/unit/vercel-runtime-config.test.mjs`, `tests/unit/reconciliation-workflow.test.mjs`, full unit/typecheck/lint and production build.
- **Expected assertions:** Seven unique valid schedules; each route is Node/force-dynamic/60 seconds and bearer protected; Node major matches CI; build succeeds with safe configuration contract.
- **Actual result:** At implementation commit `6db647e`, focused configuration tests passed 4/4, full unit passed 185/185, typecheck/lint passed and `next build` passed. Two initial build-fixture attempts correctly failed closed for mismatched auth role and missing `DB_APP_ROLE`; corrected non-secret fixture passed.
- **Security/independent review:** No Vercel setting, environment, deployment, alias or provider job was mutated. Runtime owner URL remains excluded; bearer handling unchanged; duration increase is bounded at 60 seconds and does not add retries.
- **External evidence:** Old-master deployment `7ntavowdD3CEWuCpZBq8CR97nB4m` completed. Current exact commit has no hosted deployment/CI evidence. Runtime settings, variable scopes, Production alias/protection, health and logs are unavailable.
- **Owner action:** Execute `docs/operations/vercel-runtime.md` in approved Preview and Production: prove project/settings and variable-name scopes without values, exact commit/deployment/alias, intended access protection, sanitized health/logs, browser behavior, bounded cron negatives/idempotency and rollback/governance.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository runtime contract RESOLVED)

## OPS-004
- **Priority:** P2
- **Finding:** Required CI and review governance cannot be inferred from a workflow file.
- **Root cause:** Branch-protection/secret APIs return `403 Resource not accessible by integration`; visible rulesets/environments are empty.
- **Implementation:** Least-privilege pinned CI includes type/lint/unit, migrations, auth, DB, storage, browser, RLS/static SQL, secret/history, dependency and build gates. Governance owner requirements are recorded; no unauthorized setting change was made.
- **Source files:** `.github/workflows/ci.yml`, final release report/checklist.
- **Database changes:** None.
- **Tests:** Hosted `verify` job and local workflow/config/traceability tests.
- **Expected assertions:** Exact commit passes every required gate; merge requires the named check and review; direct bypass is limited and auditable.
- **Actual result:** Previous exact-master run `46908763107` passed before current changes. Current exact-commit hosted CI and branch rules are not yet evidenced; branch/ruleset API returned 403.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Repository governance settings and required reviewers remain owner-controlled.
- **Owner action:** Require current CI `verify` for `master`, require at least one independent approval, dismiss stale approvals, block force-push/deletion and direct push except documented emergency actors; capture non-secret ruleset/check evidence and exact-commit run URL.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (CI workflow RESOLVED)

## OPS-005
- **Priority:** P2
- **Finding:** TLS and Node consistency must be explicit and externally verified.
- **Root cause:** Provider settings cannot be inferred from repository docs; mismatched runtime majors and permissive database TLS can produce environment-only failures.
- **Implementation:** Node `22.x` is aligned in package and CI and mechanically tested; Neon examples require `sslmode=verify-full`; runtime URLs and migration owner URL are separated; Vercel owner procedure verifies runtime setting.
- **Source files:** `.env.example`, `package.json`, `.github/workflows/ci.yml`, `docs/NEON-BETTER-AUTH-OPERATIONS.md`, `docs/operations/vercel-runtime.md`.
- **Database changes:** None.
- **Tests:** `tests/unit/vercel-runtime-config.test.mjs`; production build.
- **Expected assertions:** Package/CI major match, build passes, hosted runtime selects Node 22 and both database connections validate certificates.
- **Actual result:** At `6db647e`, Node contract test and production build passed. Provider TLS handshake and Vercel runtime setting are not available.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Neon `verify-full` and Vercel Node selection absent.
- **Owner action:** Verify Preview then Production pooled app/auth connections with `sslmode=verify-full`, record sanitized success, select Node 22 in Vercel, deploy exact commit and retain build/runtime version evidence.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository consistency RESOLVED)

## DOC-001
- **Priority:** P2
- **Finding:** Historical Supabase/Drizzle/bootstrap and stale schedule/provider instructions could be mistaken for active operations.
- **Root cause:** Multi-phase documentation remained discoverable after architecture changed.
- **Implementation:** Historical documents are prominently superseded; active Neon/Better Auth/R2/payment/scheduler/Vercel procedures and canonical migration path are explicit; schedule/default comments corrected; CI blocks obsolete active runtime dependencies/fallback keys.
- **Source files:** README, active operations docs, historical warning headers, CI obsolete scan.
- **Database changes:** None.
- **Tests:** CI obsolete dependency/key scan, environment contract and runtime configuration tests.
- **Expected assertions:** Active runtime/config does not require Supabase or startup schema push; canonical names/schedules match source.
- **Actual result:** Active scans pass in full unit 185/185 at `ca16c2f`; documentation changes through current issue reviewed with `git diff --check`.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** None required for repository documentation correctness; provider procedures still require their separately listed owner acceptance.
- **Status:** RESOLVED

## DOC-002
- **Priority:** P2
- **Finding:** Issue-to-test traceability could silently become incomplete or use unapproved outcomes.
- **Root cause:** Register and matrix were manually maintained without a failing completeness check.
- **Implementation:** `tests/unit/traceability.test.mjs` parses all permanent IDs (main and newly confirmed tables), requires exactly one matrix section and mandatory priority/finding/tests/actual/status fields, and restricts status vocabulary. It runs in normal unit CI.
- **Source files:** Master register, traceability matrix, `tests/unit/traceability.test.mjs`.
- **Database changes:** None.
- **Tests:** `tests/unit/traceability.test.mjs` two completeness/status cases.
- **Expected assertions:** Missing/duplicate IDs, missing evidence fields and unapproved status labels fail CI.
- **Actual result:** Focused traceability passed 2/2 after intentionally exposing and correcting legacy `PASS`/`BLOCKED` labels and parser field variants.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Exact-commit hosted CI remains required under OPS-004, but repository completeness enforcement is implemented.
- **Status:** RESOLVED

## STO-003
- **Priority:** P1
- **Finding:** Repeated/concurrent user deletion requests could issue duplicate R2 DELETE operations after the row was already pending or deleted.
- **Root cause:** `request_file_deletion` updated and returned the object path for every deletion state.
- **Source files:** `db/migrations/20261202000010_storage_deletion_idempotency.sql`, `src/dal/files.ts`.
- **Database changes:** Forward migration limits user claims to `active`/`failed`; row locking/recheck makes concurrent claims single-winner.
- **Implementation:** Pending/deleted rows return no path, while durable failed rows remain retryable.
- **Test file:** `tests/storage/files-storage.test.mjs`
- **Test case:** `failed deletion is durably queued and a retry completes without duplicate effects`
- **Assertion:** Initial transport exhaustion records `failed`; retry records `deleted`; repeated delete returns false and sends no additional request.
- **Command:** `npm run test:storage && npm run test:migrations`
- **Expected result:** 9 storage tests and migration fresh-upgrade/idempotency pass.
- **Actual result:** 9/9 passed; 39 base + 15 upgrade and zero-migration rerun passed.
- **Regression tests:** Full DB and unit suites.
- **CI run:** Pending hosted run.
- **Commit SHA:** Pending issue commit.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Real R2 transient-error acceptance BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository/emulator)

## AUTH-007
- **Priority:** P1
- **Finding:** Same database name can produce misleading target all-clear.
- **Root cause:** No authoritative expected endpoint identity contract.
- **Source files:** Readiness/preflight.
- **Database changes:** Potential marker strategy under AUTH-002.
- **Implementation:** Resolved with normalized endpoint/port/database fingerprint and explicit expected-target contract; no provider-control-plane claim is made.
- **Test file:** `tests/unit/database-target.test.mjs`
- **Test case:** `different Neon endpoints fail even when database names match`; `absence of an approved fingerprint is explicit rather than a misleading all-clear`
- **Assertion:** Same database name cannot mask a different configured endpoint and missing approval remains visibly unverified.
- **Command:** `npm test`
- **Expected result:** Target identity tests pass.
- **Actual result:** All six target tests passed within 158/158 unit tests.
- **Regression tests:** Auth readiness/preflight.
- **CI run:** Pending on current commit.
- **Commit SHA:** Pending current issue commit.
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** Neon Console project/branch metadata BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED (repository)

## OPS-006
- **Priority:** P1
- **Finding:** Latest Vercel deployment failed with inaccessible logs.
- **Root cause:** Unknown without Vercel owner credentials; local and GitHub build pass.
- **Source files:** Deployment/configuration may be implicated; no assumption made.
- **Database changes:** Unknown.
- **Implementation:** Repository diagnostics complete; external inspection required.
- **Test file:** GitHub CI/build.
- **Test case:** Production build.
- **Assertion:** Repository build succeeds.
- **Command:** `npm run build`; owner: `npx vercel inspect dpl_AaZKGGfSHJJbNb749nVomYyF4JkB --logs`
- **Expected result:** Local build pass; owner obtains sanitized root category.
- **Actual result:** Local/GitHub PASS; Vercel FAIL; CLI blocked by missing credentials.
- **Regression tests:** Full CI.
- **CI run:** GitHub PASS, Vercel FAIL.
- **Commit SHA:** `73b1575...`
- **Security review:** The authorization, isolation and safe-error controls named above remain intact; listed negative tests are the repository evidence, while external acceptance remains separate.
- **External verification:** BLOCKED.
- **Status:** BLOCKED — OWNER ACTION REQUIRED

## ONB-001
- **Priority:** P1
- **Finding:** The final SQL function already enforced platform-admin/explicit-self-service policy, but the server action did not independently check it and coverage omitted fail-closed settings, direct invocation, limit and complete atomicity.
- **Root cause:** Migration `20260101000018` repaired the authoritative SQL policy after the initial onboarding function, while page/action policy remained duplicated and the action was never updated.
- **Source files:** `src/lib/onboarding-policy.ts`, `src/app/onboarding/page.tsx`, `src/app/onboarding/actions.ts`, `db/migrations/20260101000018_platform_provisioning.sql`, `tests/unit/onboarding-policy.test.mjs`, `tests/db/onboarding-policy.test.mjs`, `tests/db/billing.test.mjs`.
- **Database changes:** None. The canonical final migration already uses `SECURITY DEFINER`, empty search path, authenticated-only execution and exact `on`/platform-admin authorization; historical migrations were not edited.
- **Implementation:** Page and action now call one shared application policy; only exact persisted `on` enables ordinary users, while verified platform admins bypass the setting. The SQL function remains authoritative against direct calls. The action returns safe invite-only UX before parsing or calling SQL.
- **Tests:** Unit policy/wiring 4/4; focused disposable-DB direct invocation/atomicity/limit 5/5; full unit and DB regressions.
- **Expected assertions:** Unauthenticated, ordinary-off, invalid and missing setting calls deny; platform admin succeeds; explicit ordinary enablement succeeds; school/settings/main campus/nine roles/owner membership/owner role/audit are atomic; sixth school is denied.
- **Actual result:** At implementation commit `f480579`, focused unit 4/4 and DB 5/5 passed; typecheck/lint passed; full unit 191/191 and full DB 172/172 passed. An initial full-DB run exposed pre-existing persisted-setting fixture dependence in `billing.test`; explicit off-state setup made it deterministic and the rerun passed.
- **Regression/security review:** No SQL privilege, RLS policy, platform-admin boundary, limit or transaction body changed. Review confirmed direct invocation remains fail closed and the application check is defense in depth rather than the authority.
- **External verification:** No external service is required for this repository authorization contract. Production deployment/migration identity remains tracked by existing AUTH/OPS owner blockers, not ONB-001.
- **Owner action:** None for ONB-001.
- **Status:** RESOLVED

## JOIN-001
- **Priority:** P1
- **Finding:** Generic join UI/action mixes parent and staff onboarding and has incompatible role/return contracts.
- **Root cause:** UI expects instant parent status text while staff SQL returns UUID and excludes parent; canonical guardian onboarding is a separate student-specific token flow.
- **Source files:** `src/app/join/**`, `src/app/claim/**`, staff and guardian SQL/DAL.
- **Database changes:** Forward repair expected with STAFF-001; historical migrations remain immutable.
- **Implementation:** `/join` is staff-only with six canonical roles, always creates a pending UUID request, and directs guardians to the student-specific `/claim` flow. Settings copy no longer advertises parent use.
- **Tests:** Staff request/review/access and guardian claim/expiry/revocation/replay/wrong-account/cross-school/UI state.
- **Expected assertions:** Generic school code never grants parent/child access; staff roles and outcomes match canonical database state.
- **Actual result:** Unit contract tests 3/3; focused DB staff tests 6/6; guardian RLS tests 7/7; typecheck/lint and full regressions passed. Generic code cannot request parent/legacy roles.
- **Regression/security review:** Canonical tenant, permission, safe-error and fail-closed boundaries reviewed; no Production operation performed.
- **External verification:** None required for repository contract.
- **Owner action:** None for repository fix.
- **Status:** RESOLVED

## STAFF-001
- **Priority:** P1
- **Finding:** Staff request and review functions reference absent legacy `public.school_members` rather than canonical memberships/roles.
- **Root cause:** Migration `20260101000016` was authored against a superseded schema and no later migration replaced its function bodies.
- **Source files:** Staff migration/functions, join action, staff-request actions/page, context/permission schema.
- **Database changes:** New forward-only function/index/grant/RLS repair required.
- **Implementation:** Forward migration `20261202000011_staff_onboarding_canonical.sql` replaces both functions with canonical memberships/roles, row locking, `members.manage`, anti-escalation, audit and safe grants.
- **Tests:** Fresh install, previous-state upgrade, idempotent rerun and end-to-end request/approve/reject/role/access tests.
- **Expected assertions:** Canonical membership and role ID are created once, anti-escalation and tenant authorization hold, context sees approved staff.
- **Actual result:** Fresh PostgreSQL database applied all 55 migrations; no legacy relation/reference remained. Upgrade verification passed 39 base + 16 upgrade and idempotent rerun. Focused DB 6/6 and full DB 181/181 passed.
- **Regression/security review:** Canonical tenant, permission, safe-error and fail-closed boundaries reviewed; no Production operation performed.
- **External verification:** Production migration application remains owner-controlled after repository verification.
- **Owner action:** Apply approved migration only after backup/change approval.
- **Status:** RESOLVED

## AUTH-CLAIM-001
- **Priority:** P1
- **Finding:** Guardian claim redirects inside a broad catch and returns raw exceptions.
- **Root cause:** Framework redirect control flow and database exceptions are not separated.
- **Source files:** `src/app/claim/actions.ts`, claim UI and guardian invitation SQL.
- **Database changes:** None expected.
- **Implementation:** Claim action validates token shape, hashes it, catches only database work, maps errors safely, and redirects after the catch. Duplicate action was removed.
- **Tests:** Success navigation plus expired/revoked/used/wrong-account/cross-school safe failures.
- **Expected assertions:** Redirect occurs outside catch; no raw SQL/driver/framework message reaches users; token transaction semantics remain.
- **Actual result:** Unit claim tests 3/3 and guardian DB tests 7/7 passed, including replay, expiry, supersession, wrong-account and cross-tenant behavior. A Playwright success journey was added and passed in hosted CI run `46943382860` (Chromium suite 3/3).
- **Regression/security review:** Canonical tenant, permission, safe-error and fail-closed boundaries reviewed; no Production operation performed.
- **External verification:** None required.
- **Owner action:** None.
- **Status:** RESOLVED

## PERM-001
- **Priority:** P2
- **Finding:** TypeScript permissions/role templates differ from canonical SQL keys and grants.
- **Root cause:** Two manually maintained catalogues evolved independently.
- **Source files:** `src/lib/permissions.ts`, role/permission migrations, context/nav/DAL/actions.
- **Database changes:** To be determined after complete reference/catalog diff.
- **Implementation:** TypeScript catalogue and role templates now mirror the 30 canonical SQL permission keys and nine canonical role keys.
- **Tests:** Catalogue/reference/navigation/action consistency CI gate.
- **Expected assertions:** Every referenced permission/role exists and UI exposure agrees with effective authorization.
- **Actual result:** Unit catalogue tests 3/3 and live disposable-DB catalogue tests 2/2 passed; typecheck/lint passed.
- **Regression/security review:** Canonical tenant, permission, safe-error and fail-closed boundaries reviewed; no Production operation performed.
- **External verification:** None required.
- **Owner action:** None.
- **Status:** RESOLVED

## DEBUG-001
- **Priority:** P2
- **Finding:** `/debug` exposes context and staff-request data to any active school member.
- **Root cause:** Development diagnostics were shipped in the authenticated route tree without environment/admin restriction.
- **Source files:** `src/app/(app)/debug/page.tsx` and route/navigation tests.
- **Database changes:** None.
- **Implementation:** Removed the production `/debug` route.
- **Tests:** Production absence and unauthorized denial.
- **Expected assertions:** Ordinary members cannot access context/request diagnostics.
- **Actual result:** Unit route-absence assertion passed; typecheck/lint passed after clearing stale generated Next types.
- **Regression/security review:** Canonical tenant, permission, safe-error and fail-closed boundaries reviewed; no Production operation performed.
- **External verification:** None required.
- **Owner action:** None.
- **Status:** RESOLVED

## DEBUG-002
- **Priority:** P2
- **Finding:** Staff-request page lacks explicit application-layer permission enforcement.
- **Root cause:** Page relied on RLS/SQL while navigation and actions used inconsistent permission names.
- **Source files:** `src/app/(app)/settings/staff-requests/**`, `src/lib/nav.ts`, staff SQL functions.
- **Database changes:** Coordinated with STAFF-001/PERM-001 if permission key changes are required.
- **Implementation:** Staff-request page and review actions now require canonical `members.manage`; SQL independently enforces the same permission.
- **Tests:** Permitted and denied page/action roles.
- **Expected assertions:** Only canonical member managers can view/review requests; SQL remains independent enforcement.
- **Actual result:** Unit authorization source assertion and DB unauthorized-review test passed; focused staff DB suite 6/6.
- **Regression/security review:** Canonical tenant, permission, safe-error and fail-closed boundaries reviewed; no Production operation performed.
- **External verification:** None required.
- **Owner action:** None.
- **Status:** RESOLVED

## NAV-001
- **Priority:** P1
- **Finding:** Staff Requests navigation declared obsolete `users.manage` while route, actions, SQL and canonical catalogue use `members.manage`.
- **Root cause:** Navigation was added after catalogue convergence without a whole-NAV catalogue assertion.
- **Source files:** `src/lib/nav.ts`, `src/lib/permissions.ts`, staff-request page/actions, `tests/unit/permission-catalogue.test.mjs`.
- **Database changes:** None; SQL authorization remains unchanged and authoritative.
- **Implementation:** Replaced only the stale navigation key and added traversal/visibility tests; no compatibility permission was introduced.
- **Tests:** Focused permission unit 5/5; full unit 205/205; DB unauthorized review remains covered.
- **Expected assertions:** Every NAV permission is canonical or `*`; Staff Requests appears only with `members.manage`; direct page/action/SQL denial remains.
- **Actual result:** Passed locally at implementation commit `7e8a5bc`; hosted CI pending.
- **Regression/security review:** UI visibility now agrees with three independent enforcement layers and grants no access itself.
- **External verification:** None required for repository contract.
- **Owner action:** None after hosted CI passes.
- **Status:** RESOLVED

## STAFF-UI-001
- **Priority:** P1
- **Finding:** Rejection reason was labelled optional and action accepted untrimmed/unvalidated input although SQL requires 3–300 characters.
- **Root cause:** Client/action contract was not updated with migration 55.
- **Source files:** staff-request UI/actions, `src/lib/staff-onboarding.ts`, migration 55, focused unit/DB/E2E tests.
- **Database changes:** None; existing SQL constraint remains the final integrity boundary.
- **Implementation:** Required labelled form with min/max attributes, shared UUID/reason validation and trimming, safe errors, preserved input on validation failure and revalidation of request/member pages.
- **Tests:** Application boundaries empty/whitespace/1/2/3/300/301; direct SQL boundaries same; focused DB 7/7; browser form attributes and successful review journey added.
- **Expected assertions:** Only trimmed 3–300 reasons reach SQL; invalid UUID/reasons return safe structured state; no raw driver errors escape.
- **Actual result:** Focused unit and DB passed at `7e8a5bc`; full unit 205/205 and DB 182/182 passed. Hosted runs through `46960589432` pass 7/8 journeys but the browser approval action leaves the request pending, so end-to-end review is not accepted.
- **Regression/security review:** Authorization still occurs before validation; SQL keeps row locking, tenant permission and integrity enforcement.
- **External verification:** None required.
- **Owner action:** None after hosted CI passes.
- **Status:** OPEN

## SUB-UI-001
- **Priority:** P1
- **Finding:** Read-only subscription viewers also received an actionable platform checkout form despite API/SQL requiring `settings.manage` or platform administration.
- **Root cause:** Subscription page did not distinguish view access from payment-initiation access.
- **Source files:** subscription page/component, checkout route, `src/lib/subscription-access.ts`, unit and E2E authorization tests.
- **Database changes:** None; `create_platform_checkout()` remains unchanged.
- **Implementation:** Read-only plan/usage remains visible; checkout is rendered only for authorized contexts. Others receive a clear non-interactive message. API now authorizes and binds invoice/school before revealing provider readiness; its existing checks and SQL authorization remain.
- **Tests:** Pure role visibility matrix; browser authorized/unauthorized rendering; direct API unauthorized, malformed-ID and cross-tenant attempts.
- **Expected assertions:** Teacher can view plan but no phone/payment form; owner can see it; API returns fail-closed 403/400/403-or-404 without provider invocation.
- **Actual result:** Unit tests and full 205/205 passed at `7e8a5bc`; browser suite discovered; hosted execution pending.
- **Regression/security review:** Front end is defense in depth only; API and SQL remain independent financial boundaries.
- **External verification:** Actual AzamPay acceptance remains owner-controlled and blocked.
- **Owner action:** Approved sandbox payment acceptance after repository CI passes.
- **Status:** RESOLVED

## DOC-003
- **Priority:** P1
- **Finding:** Active reports cited pre-PR #7 SHA/status, 53/54 migrations and stale test totals/findings.
- **Root cause:** PR #7 merged after its final report snapshot, while several historical reports remained labelled current.
- **Source files:** six active remediation documents and `tests/unit/traceability.test.mjs`.
- **Database changes:** None.
- **Implementation:** Refreshed exact merged baseline, migration/checksum evidence, architecture, issue statuses, validation evidence and release decision; historical reports are explicitly superseded rather than erased. Traceability now uses multi-segment IDs, exact register/matrix set equality, status consistency and focused-test evidence fields.
- **Tests:** Strengthened traceability checker plus full unit suite.
- **Expected assertions:** No duplicate/missing/extra IDs; matrix and register statuses agree; resolved issues name focused tests and actual evidence; active reports identify PR #7 as merged.
- **Actual result:** Local traceability evidence pending final document/checker commit and hosted CI.
- **Regression/security review:** Documentation distinguishes repository evidence from owner-controlled Production/provider acceptance.
- **External verification:** Owner blockers cannot be closed by documentation.
- **Owner action:** Review release gates and attach real environment evidence.
- **Status:** RESOLVED

## CI-001
- **Priority:** P0
- **Reproduction/root cause:** Master run `46969416530` inherited `APP_URL=http://127.0.0.1:3100` while `next start` sets production mode. `src/lib/better-auth.ts` correctly rejects non-HTTPS production origins and marks cookies Secure. Merely changing the string would not make Chromium transport secure.
- **Impact:** Production-browser acceptance could not exercise authentication and the fail-closed aggregate correctly blocked release.
- **Implemented fix:** `scripts/e2e-production-server.mjs` creates a one-day ephemeral localhost certificate, starts production-built Next on internal HTTP port 3101, and exposes only an HTTPS reverse proxy on 3100 with preserved Host plus `X-Forwarded-Host`, `X-Forwarded-Port` and `X-Forwarded-Proto: https`. Playwright and `APP_URL` share `https://127.0.0.1:3100`; certificate errors are ignored only by the disposable Playwright client. Production HTTPS checks are unchanged.
- **Test files/cases:** `tests/unit/ci-workflow.test.mjs` validates origin/proxy/build/start and fail-closed job topology; `tests/e2e/auth-feature.spec.ts` asserts HTTPS and Secure session cookies.
- **Actual result at commit:** Local HTTPS smoke returned HTTP 200, HSTS and the login page over the ephemeral TLS endpoint at code candidate `c53146f172293461a1e229b78d8945d2cd70b6cf`. Hosted production-browser and every independent gate passed twice consecutively on implementation candidate `c53146f172293461a1e229b78d8945d2cd70b6cf`: runs `46980727006` and `46981229680`.
- **Regression/security review:** Certificate/key live only in an OS temporary directory and are removed on shutdown; Next remains loopback-only; no production certificate, environment or cookie policy changed; no `rejectUnauthorized:false` was added to runtime code.
- **Status:** RESOLVED

## STAFF-E2E-001
- **Priority:** P0
- **Reproduction/root cause:** PR #8 runs `46961647764` and `46963378225` showed an Approve button click with no matching server-action POST and a request that remained pending. The control was server-rendered as `type=button` and depended entirely on a hydrated React `onClick`; a click before hydration had no browser default submission behavior.
- **Impact:** A valid reviewer could see a permanently pending request even though SQL authorization and persistence logic were correct.
- **Implemented fix:** Approval and rejection now use FormData-backed Next server actions through native forms and `useActionState`; rejection disclosure uses native `details`. The action still calls `requireSchool("members.manage")`, enters `withUser` restricted context and invokes the unchanged canonical SQL function. Safe mapped errors use `role=alert`; successful actions revalidate relevant paths.
- **Test files/cases:** `tests/unit/staff-onboarding.test.mjs` enforces native server-action forms and safe boundaries; `tests/db/staff-onboarding.test.mjs` proves unauthorized denial, anti-escalation, final review, exactly one membership and audit row; `tests/e2e/role-authorization.spec.ts` observes a real POST and asserts persisted request, membership, role, rejection reason and audit state after reload/sign-in.
- **Actual result at commit:** Unit 208/208 and disposable PostgreSQL DB 182/182 passed locally; the focused DB suite includes 7 staff cases. Hosted production-browser acceptance passed twice on implementation candidate `c53146f172293461a1e229b78d8945d2cd70b6cf` in runs `46980727006` and `46981229680`; each run passed all 8 journeys and the fail-closed aggregate.
- **Regression/security review:** `members.manage`, `can_assign_role`, tenant predicates, row lock, anti-escalation, canonical membership and audit function are unchanged. Applied migration `20261202000011` was not edited. Raw database errors remain hidden.
- **Status:** RESOLVED

## DOC-004
- **Priority:** P1
- **Finding:** Active reports described PR #7-era evidence and omitted the externally merged failed PR #8/#9 history, current master `2c738e5`, isolated CI and HTTPS remediation.
- **Implementation:** Refreshed all eight active remediation documents with current baseline, root causes, evidence boundaries, owner gates, permanent IDs and NOT READY classification.
- **Test files/cases:** `tests/unit/traceability.test.mjs` enforces register/matrix ID equality and mandatory evidence fields.
- **Actual result:** Traceability is included in the 208/208 local unit pass. Final exact-head run URLs must be inserted only after those runs complete.
- **Regression/security review:** Historical snapshots are superseded, not deleted; provider/Production claims remain explicitly blocked rather than inferred.
- **Status:** RESOLVED

## GOV-001
- **Priority:** P1
- **Finding:** PR #8 and PR #9 were merged externally despite explicit NOT READY evidence; PR #8 had no submitted review and failed exact-head CI. Rulesets API returned an empty list while classic protection was unreadable with 403, which does not prove protection absence.
- **Plan/implementation:** Repository CI now has independent mandatory jobs and a fail-closed aggregate. This remediation will open a new focused PR and will not merge it. Governance settings are not modified by this work.
- **Test files/cases:** `tests/unit/ci-workflow.test.mjs` verifies all mandatory jobs run independently and every non-success result blocks `Required checks`.
- **Actual result:** Workflow topology test passed locally. Authoritative branch protection, required-review and bypass evidence remains unavailable.
- **Security/independent review:** Repository controls reduce skip-on-failure risk, but workflow YAML cannot establish GitHub enforcement. An independent human review has not yet been submitted.
- **Owner action:** Require `Required checks`, at least one independent approval, stale-approval dismissal, force-push/deletion denial and documented emergency bypass; provide non-secret settings evidence. Do not merge this remediation until two consecutive exact-head runs pass.
- **Status:** BLOCKED — OWNER ACTION REQUIRED

## GOV-002
- **Priority:** P0
- **Finding:** PR #11 was merged after its Production browser acceptance and `Required checks` failed, with no formal review submission.
- **Implementation:** Repository CI remains fail-closed. No source edit can enforce the owner-controlled merge policy; an authorized owner must require `Required checks`, one independent approval, stale-review dismissal, deletion/force-push restrictions and auditable, bounded bypass actors.
- **Test files/cases:** `.github/workflows/ci.yml`; `tests/unit/ci-workflow.test.mjs`; owner-run failed-check merge-negative verification.
- **Actual result:** PR run `47040334009` failed, then PR #11 merged at `2026-12-03T05:11:04Z`; master run `47040708580` reproduced the failure. Reviews are empty. Rulesets returned `[]`; classic protection returned HTTP 403, so actual configuration is unverified.
- **Security/independent review:** No independent review is recorded. The integration did not alter GitHub settings or infer configuration from denied access.
- **Owner action:** Inspect/configure master protection with authorized admin access; export non-secret rules and bypass actors; prove failed/cancelled/missing `Required checks` cannot merge normally; retain audit evidence.
- **Status:** BLOCKED — OWNER ACTION REQUIRED

## SUP-001
- **Priority:** P1
- **Finding:** `replyTicketAction()` named four `ticket_replies` columns but supplied three expressions and parameters, producing SQLSTATE 42601.
- **Implementation:** Preserve `requireSchool()` and restricted `withUser(ctx.userId, ...)`; insert four parameters including `ctx.userId`; preserve safe error mapping and support-detail revalidation.
- **Test files/cases:** `tests/db/support-replies.test.mjs` exact school/ticket/body/author insert and two cross-tenant denials; `tests/e2e/communications-support.spec.ts` create/reply/persist/reload/resolve/reload flow.
- **Actual result:** Focused restricted-role DB tests passed, and the complete browser support journey passed on PR #12 head `acba472319aad06945c14cd77fd98645e482b3c8` in runs `47049939005` and `47050250674`.
- **Security/independent review:** No owner connection or RLS bypass was added. Composite tenant FK and restricted-role RLS are asserted. Raw SQL errors remain mapped by `safe()`.
- **Status:** RESOLVED

## E2E-PAY-001
- **Priority:** P1
- **Finding:** The stale-token assertion queried nonexistent `public.payments.gateway_reference`; that field belongs to `public.gateway_orders`.
- **Implementation:** Use a valid-length stale public token, query `gateway_orders.public_token`, and compare before/after counts for orders, payments, allocations, receipts, gateway events and settlement verifications.
- **Test files/cases:** `tests/e2e/payments-storage.spec.ts` unauthorized checkout, malformed invoice and stale public status capability.
- **Actual result:** PR #12 head `acba472319aad06945c14cd77fd98645e482b3c8` passed this browser case in exact-head runs `47049939005` and `47050250674`.
- **Security/independent review:** No schema/migration change was made. The test does not synthesize provider confirmation or call a live provider.
- **Status:** RESOLVED

## E2E-FILE-001
- **Priority:** P2
- **Finding:** `/file/i` matched both document type and file input, causing strict-mode failure.
- **Implementation:** Target stable `#up-file`; retain normal UI signed PUT/confirm/download/delete lifecycle, exact bytes/hash/size, restricted access and durable deletion-state checks against local S3 only.
- **Test files/cases:** `tests/e2e/payments-storage.spec.ts`; existing `tests/storage/files-storage.test.mjs` lifecycle/retry coverage.
- **Actual result:** The stable `#up-file` locator and upload/metadata/download path passed on PR #12 head in runs `47049939005` and `47050250674`. The distinct post-merge delete-action race is tracked as E2E-FILE-002.
- **Security/independent review:** Harness endpoint remains the local in-memory S3 fixture. Signed URLs, tenant key scope, metadata confirmation and private access were not weakened.
- **Status:** RESOLVED

## E2E-FILE-002
- **Priority:** P1
- **Finding:** The browser test reloaded immediately after delete confirmation, aborting its own Next server-action POST before durable deletion completed.
- **Implementation:** Await the delete dialog's successful close, then boundedly poll the exact file row for `deletion_status='deleted'` and one attempt before reloading and asserting UI/API/DB state.
- **Test files/cases:** `tests/e2e/payments-storage.spec.ts` private upload/download/delete lifecycle; `tests/storage/files-storage.test.mjs` durable deletion/retry contract.
- **Actual result:** Master run `47050860663` failed 1/20 with the delete POST recorded as status -1. The deterministic completion correction passed all 20 Chromium tests on exact implementation head `56e66df7d1b450ecfcb47d4d90f2f930fc7d1104` in runs `47053198579` and `47053201389`.
- **Security/independent review:** No sleep, retry, reduced assertion or production component change was introduced. Private storage, signed URLs, authorization and durable deletion semantics remain unchanged.
- **Status:** RESOLVED

## SUP-002
- **Priority:** P1
- **Finding:** The historical `ticket_replies_insert` RLS policy checked membership/platform administration but did not bind `author_user_id` to `auth.uid()` or reserve `from_platform=true` for platform administrators.
- **Implementation:** New forward-only migration `20261203000012_support_reply_identity_policy.sql` replaces only the insert policy: every author must equal `auth.uid()`; school members may write ordinary replies; platform-origin replies require platform administration.
- **Test files/cases:** `tests/db/support-replies.test.mjs` covers member success, spoofed author denial, forged platform flag denial, correctly attributed platform success, spoofed platform author denial, foreign school denial and composite school/ticket mismatch.
- **Actual result:** Fresh disposable migration applied 56/56; focused restricted-role support tests passed 4/4; full DB passed 186/186. Exact implementation head `56e66df7d1b450ecfcb47d4d90f2f930fc7d1104` passed all mandatory hosted jobs in runs `47053198579` and `47053201389`.
- **Security/independent review:** Historical migrations are untouched. The application action continues to use `requireSchool()`, `withUser(ctx.userId, ...)` and explicit `ctx.userId`; the policy adds defense in depth without owner-role bypass.
- **Status:** RESOLVED

## DOC-005
- **Priority:** P1
- **Finding:** Documentation drift recurred after PR #15 merged: active reports and README still identified PR #14 master and its 57/58 migration state as current.
- **Implementation:** Reconcile active banners, baseline, issue register, traceability matrix, QA-002 plan, owner/user templates and README to PR #15 master; add `POST_PR15_RELEASE_REMEDIATION_2026-12-02.md` as the new authoritative candidate report while retaining PR #11–#15 evidence as history.
- **Test files/cases:** `tests/unit/traceability.test.mjs` verifies register/matrix equality, current master SHA/tree, post-merge run and 58-migration inventory.
- **Actual result:** Active material identifies master `1691ebd494fe693115baa0613a2df9d2c4757861`, tree `d41fc96af20b3d06f19c601a6a567ca241b34052`, candidate runs `47063561435`/`47064001648`, master run `47065029004`, absent formal review and 58 immutable migrations. The new report separates final-candidate hosted validation from completed documentation reconciliation.
- **Security/independent review:** Documentation separates repository doubles from owner-controlled provider/Production acceptance and retains the unreviewed NOT READY merge chronology. Independent review remains absent.
- **Status:** RESOLVED

## TT-001
- **Priority:** P1
- **Finding:** Migration 57 serialized and compared timetable conflicts by numeric period, permitting overlapping clock intervals under different period IDs and omitting time-only trigger updates.
- **Implementation:** Forward-only migration `20261203000014_academic_concurrency_and_timetable_intervals.sql` replaces the function with half-open interval checks for class/stream, teacher and normalized room, locks the school/year/day domain in deterministic order, and expands update columns while retaining subject/class validation.
- **Test files/cases:** `tests/db/academic-workflows.test.mjs` covers different-period overlap, class-wide/stream overlap, teacher, normalized room, adjacency, unattached subject, time-only update and concurrent insert serialization; static unit contract remains supplementary.
- **Actual result:** Repository implementation passed the hosted database/security/build/browser gates at `3da49ce9686a18b35d55395b28b9c577abef50bc` in run `47063130317`.
- **Security/independent review:** Restricted authenticated-role writes, composite tenant keys, RLS and audit triggers remain in force. Independent review is pending.
- **Status:** RESOLVED

## TERM-001
- **Priority:** P1
- **Finding:** Term activation read its parent year without a lock, year deactivation did not serialize against concurrent child activation, and parent date edits could strand existing terms outside the year.
- **Implementation:** Migration 58 locks the parent academic-year row during term validation and locks child terms during current-state/date changes; parent date shrink and current-year deactivation with a current term fail closed.
- **Test files/cases:** `tests/db/academic-workflows.test.mjs` covers valid/invalid dates, non-current parent rejection, unsafe date shrink and a deterministic two-client activation/deactivation interleaving.
- **Actual result:** Repository implementation passed the hosted database/security/build/browser gates at `3da49ce9686a18b35d55395b28b9c577abef50bc` in run `47063130317`.
- **Security/independent review:** Database enforcement applies to every permitted write path, not only UI actions. Independent review is pending.
- **Status:** RESOLVED

## DB-TEST-001
- **Priority:** P1
- **Finding:** Migration 57 was represented only by source-text assertions and incidental fixture failures, without direct PostgreSQL behavior or concurrency tests.
- **Implementation:** Added a dedicated restricted-role PostgreSQL suite with two tenant fixtures, exact SQLSTATE/durable-state assertions and deterministic backend wait barriers for concurrent writes.
- **Test files/cases:** `tests/db/academic-workflows.test.mjs`; `tests/unit/academic-workflow-invariants.test.mjs` remains a supplementary architecture guardrail.
- **Actual result:** Dedicated behavior/concurrency tests passed in the Database and identity job at `3da49ce9686a18b35d55395b28b9c577abef50bc` in run `47063130317`.
- **Security/independent review:** Tests use disposable PostgreSQL, the authenticated role and normal RLS claims; no Production or owner runtime credentials are used. Independent review is pending.
- **Status:** RESOLVED

## PAY-002
- **Priority:** P1
- **Finding:** The AzamPay token client assumed a 55-minute lifetime when the provider omitted expiry, allowing an unverifiable credential lifetime.
- **Implementation:** Require a successful token envelope with an explicit ISO expiry; reject missing, malformed, expired or within-skew expiry values without caching the token.
- **Test files/cases:** `tests/unit/azampay-client.test.mjs` missing, malformed and expired token responses.
- **Actual result:** Repository implementation complete; exact final-candidate hosted evidence pending.
- **Security/independent review:** Token values remain unlogged and cache keys remain environment/client scoped. Real provider acceptance remains owner-controlled.
- **Status:** RESOLVED

## PAY-003
- **Priority:** P1
- **Finding:** Platform payment configuration silently selected sandbox when `PLATFORM_AZAMPAY_ENVIRONMENT` was absent.
- **Implementation:** Require explicit canonical `sandbox` or `production` plus complete app name, client ID, client secret and API key; otherwise provider configuration is unavailable and callers fail closed.
- **Test files/cases:** `tests/unit/environment-contract.test.mjs` rejects source-level fallback and requires the explicit enum guard.
- **Actual result:** Repository implementation complete; exact final-candidate hosted evidence pending.
- **Security/independent review:** Platform and school credential namespaces remain separate. Vercel environment metadata/values remain owner-controlled.
- **Status:** RESOLVED

## PAY-004
- **Priority:** P1
- **Finding:** Untrusted checkout/status JSON was cast to TypeScript types, permitting malformed or ambiguous status bodies, and returned transaction identifiers were not bound to the queried reference.
- **Implementation:** Add runtime parsers for token, checkout and status envelopes; status requires exactly one typed entry and a provider identifier, and the returned transaction/PG reference must exactly equal the queried stored reference.
- **Test files/cases:** `tests/unit/azampay-client.test.mjs` malformed checkout, empty/multiple/missing-ID status, mismatched reference and exact-match success.
- **Actual result:** Repository implementation complete; exact final-candidate hosted evidence pending.
- **Security/independent review:** Settlement still requires provider status, exact amount/currency, one-time settlement token and role-separated database execution. Real AzamPay evidence remains owner-controlled.
- **Status:** RESOLVED
