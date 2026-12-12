# Section 1 — tenant isolation and authorization

**Verdict: NOT CLOSED.** Baseline 2026-12-03T20:08:25Z: `origin/master` bc1dddc1e0d14920db5b3a53e5b58aa3361d5398, assigned branch `arena/d5b46d4e-new-school-management-saas-dev`, originally at 79a5f712dbc61ca81e77421fff2598869518f998 and clean. Shallow checkout initially prevented an ancestry check; `git fetch --unshallow origin` restored ancestry and `git merge --ff-only origin/master` fast-forwarded the assigned branch to the exact baseline; the two initial trees were identical. The requested branch name cannot be used under the session's branch constraint. No production access or provider calls were made. No schema or application fix has been made.

PR #22 is merged at this master commit: https://github.com/qountau/new-school-management-saas-development/pull/22. Its migration 66 (`20261203000022_guardian_communication_revocation.sql`) and 67 (`20261203000023_subscription_usage_integrity.sql`) are present; do not edit or reimplement them. Master CI https://github.com/qountau/new-school-management-saas-development/actions/runs/47177852656 reports success for Quality, Database and identity, Production browser acceptance, Security and repository policy, Production build and Required checks. This is historical CI, not proof of the new attack scenarios or live deployment state.

## Protected feature register

The existing `docs/remediation/FEATURE_PRESERVATION_REGISTER.md` is preserved. Each item below is **not verified in this audit after changes**; existing suite paths are starting points, not proof of the specific journey. No product code was changed.

| Journey | Entry points | Reproducible protection to run on disposable environment |
|---|---|---|
| Login, active-school selection, role dashboards/menus | `src/lib/auth.ts`, `src/lib/context.ts`, `src/app/actions/session.ts`, `src/lib/nav.ts` | auth suites; `tests/e2e/auth-feature.spec.ts`, `role-authorization.spec.ts`; add multi-school and stale-session cases |
| Students and enrollment | `src/dal/students.ts`, `src/app/(app)/students/` | `tests/unit/student-dal-authorization.test.mjs`, RLS DB and role browser tests; add same/wrong school create/update/archive/enroll cases |
| Guardian invitation, claim, my children, revoke/restore | `src/lib/guardian-invitations.ts`, `src/app/claim/`, `src/app/(app)/my-children/`, migrations 66 and earlier | guardian unit, RLS DB and role browser tests; add sibling/revocation and restore cases |
| Staff and role management | `src/app/(app)/staff/`, `settings/members/`, `src/lib/staff-onboarding.ts` | staff DB and browser suites; add cross-school role and membership substitutions |
| Exams/results and teacher access | `src/dal/exams.ts`, `src/app/(app)/exams/`, examination migrations | academic DB, attendance-exams and role browser suites; add two-school direct RLS tests |
| Finance | `src/dal/finance.ts`, `src/app/(app)/finance/` | finance DB and browser suites; add unauthorized direct URLs and substituted IDs |
| File upload/download and exports | `src/app/(app)/files/`, `src/app/api/files/[id]/route.ts`, `src/app/api/export/[kind]/route.ts` | storage and payments-storage browser suites; add forged school/file ID checks |
| Announcements, messaging, SMS, notifications | `src/app/(app)/announcements/`, `src/lib/sms/dispatch.ts`, `src/app/api/cron/sms/`, migrations 64–66 | SMS DB, communications browser; add cross-school fan-out and concurrent revoked-guardian delivery tests |
| Platform administration, MFA | `src/app/platform/`, `src/lib/platform.ts`, `src/lib/context.ts` | platform DB and `tests/e2e/platform-mfa.spec.ts`; add isolation and MFA-negative checks |
| Subscription plan/usage and trigger quotas | `src/dal/subscription.ts`, migrations 65–67 | `tests/db/quota-integrity.test.mjs`; extend to plan, trigger and cross-school negative/positive paths |
| Runtime/worker role contracts | `src/lib/db.ts`, `src/lib/worker-db.ts`, `scripts/lib/runtime-role-readiness.mts` | `tests/db/runtime-role-contract.test.mjs`, `tests/unit/runtime-role-readiness.test.mjs`; inspect deployed role and ACL state separately |

## Initial inventory and coverage

Discovered 250 source files, 67 SQL migration files, 20 DAL files, route handlers under `src/app/api/`, server actions under `src/app/`, two workflow files, DB/auth/storage/unit/E2E suites and RLS scripts. Full table/ownership/FK/policy/ACL/function/trigger/storage inventory and per-export action/route/DAL matrix **not built**. Full audit of all DAL, actions, routes, pages, migrations, service roles, dynamic SQL, caches, RLS and workers remains outstanding. Initial reading covered README, package scripts, workflow, preservation register, migrations 64–67 and candidate definitions, request context/DB role helpers, RLS scanners and selected DB suites. Earlier remediation reports are leads, not independently reverified. No completed full cycle; minimum three cycles and two consecutive clean full cycles are unmet.

## Findings and hypotheses — source-derived, runtime NOT VERIFIED

These are actionable material risks, not verified claims about the live database. The applicable migrations and grants are in source but actual deployed definitions, owners and ACLs may differ; migration 17 deliberately leaves an existing `check_school_subscription` definition untouched. Each needs a failing two-tenant regression test against the old schema, a forward-only fix, positive-path tests and fresh/upgrade verification. Do not assume historic CI covers them.

* **S1-001 — CRITICAL / SUSPECTED:** `20260101000011_examinations.sql:61–76` creates global `is_teacher()` using an active membership in any school; `exams_select` ORs it with row-school `has_permission`. SELECT is granted to authenticated. A teacher in A may read B exam headers by list or ID when RLS is evaluated. No later replacement of that policy was found by the search performed. Expected fix: scope teacher/academic/head role to the row's active school, preserve authorized teacher and results-view access. Need direct authenticated two-school tests with active/inactive membership and school status. Actual deployed policy and grant not checked.
* **S1-002 — HIGH / SUSPECTED:** `20260101000012_communication.sql:113–147,189–190`: SECURITY DEFINER `notify_announcement` accepts school and announcement IDs, checks publication and tenant ID binding but has no caller permission check; authenticated EXECUTE granted in the source. A user who knows B's published announcement ID may cause repeated fan-out to B's guardians/staff; response count may expose audience size. Inspect actual ACL and definition and test cross-school, wrong role, same-school publisher and no side effects. Candidate fix: permission revalidation in function before lookup/fan-out, preserving legitimate publishing paths; inspect `src/app/(app)/announcements/actions.ts` and any internal callers first.
* **S1-003 — HIGH / SUSPECTED:** `20260101000017_platform_admin.sql:259–294` conditionally creates SECURITY DEFINER `check_school_subscription(uuid)` that updates and returns the supplied school's subscription status without a membership check; grants authenticated EXECUTE. If that definition is installed, another tenant can infer status and cause the past-due transition. Conditional creation means even a fully migrated database might have a different body: read `pg_get_functiondef`, owner and ACL on disposable and live read-only targets. Test own school, cross-school, platform policy and intended internal callers; avoid blindly overwriting an unknown live implementation.
* **S1-004 — HIGH / SUSPECTED:** migration 64 (`20261203000020_sms_claim_ownership.sql:8–23`) claims queued SMS and starts delivery without checking an active student/guardian link. Migration 66 hardens outbox/notification SELECT and `send_message` but does not replace those worker functions. `src/lib/sms/dispatch.ts` calls `begin_sms_delivery` then provider; a revocation before claim or before start may not stop the message. Test both stages and real transaction interleavings with synthetic recipients and mocked provider. Concurrency requires a clear linearization boundary: external provider I/O cannot be recalled after the database transaction commits; do not claim absolute revocation once an attempt has begun. Preserve non-student SMS, retry, claim ownership and quota behavior when designing the fix.

Prior fixes: migration 66 active-link read/fan-out logic and 67 tenant checks and atomic quota reservation were inspected statically, but regression and concurrency suites were not executed locally. Runtime membership assessment unit tests pass; actual PostgreSQL 16 membership options and service-role isolation are NOT VERIFIED locally or on Neon. `tests/db/sms-dispatch.test.mjs` has claim/start/recovery tests but no identified revoke-before-claim or revoke-before-attempt case. `scripts/check-rls.mjs` dynamically discovers ordinary public tables containing `school_id`, but this cannot cover ownership through other keys, views, all policy role/predicate semantics or two-school attacks. `scripts/audit-rls-writes.mjs` walks TS/TSX under `src`, uses regex and reports interpolated SQL paths; it cannot prove interpolated SQL or authorization safe.

## Commands and outcomes

All commands were run from repository root unless specified. Values below are synthetic placeholders, not real credentials.

| Command | Result |
|---|---|
| `git status --short --branch`; `git fetch origin master`; `git rev-parse origin/master`; `date -u +%FT%TZ` | PASS; clean, SHA/time above |
| `git merge --no-edit origin/master` | FAIL 128, shallow unrelated histories; no merge made |
| `git rev-parse --is-shallow-repository`; `git rev-parse HEAD^{tree} origin/master^{tree}`; `git fetch --unshallow origin`; `git merge-base HEAD origin/master`; `git merge --ff-only origin/master` | PASS; identical initial trees; true common ancestor restored; fast-forwarded |
| `gh pr view 22 --json number,title,state,mergedAt,mergeCommit,headRefName,baseRefName,url,files,commits` | PASS; merged PR and 66–67 confirmed |
| `gh run list --branch master --limit 5 --json databaseId,status,conclusion,headSha,url,workflowName`; `gh run view 47177852656 --json jobs` | PASS; master CI as above |
| `npm ci` | PASS, 480 packages, zero reported vulnerabilities; Node v22.22.3/npm 10.9.8 |
| `npm run typecheck && npm run lint && npm test` | PASS; 243 unit tests passed, 0 failed/skipped |
| `npm audit --audit-level=moderate` | PASS, 0 vulnerabilities |
| `npm run check:rls`; `npm run audit:rls` | BLOCKED/exit 1; DATABASE_URL and DB_APP_ROLE not configured; no target contacted |
| `npm run test:storage` | BLOCKED/exit 1; DATABASE_URL missing at import. Not a demonstrated product regression |
| `NEXT_TELEMETRY_DISABLED=1 DATABASE_URL=<synthetic local URL> AUTH_DATABASE_URL=<same synthetic login> DB_APP_ROLE=authenticated BETTER_AUTH_SECRET=<synthetic> APP_URL=https://example.invalid npm run build` | FAIL: deliberately invalid same-login auth config |
| same build with distinct synthetic `app` and `better_auth_runtime` logins | PASS: compile, typecheck and 48/48 static pages; no database connection proved |
| `sudo -n apt-get update -o Acquire::Retries=0 -o Acquire::http::Timeout=5` | exit 0 with warnings: Debian package hosts unreachable, no indexes downloaded; no packages installed |
| `command -v psql`, `postgres`, `docker`, `gitleaks`, `semgrep`, `codeql` | unavailable. `DATABASE_URL`, `AUTH_DATABASE_URL`, `TEST_DATABASE_URL` unset. No local disposable PostgreSQL positively identified. |
| `rg` over migrations for candidate functions/policies and SMS guardian revalidation; `cat` relevant migrations/tests/helpers | PASS as searches/reads, findings limited as above |

Not run: `npm run ci` because it invokes migrations and no verified disposable target exists; `test:db`, `test:migrations`, `test:auth`, E2E, fresh/upgrade migration tests, Gitleaks history scan, Semgrep/CodeQL. Master hosted CI is not a substitute for the missing attack tests. Gitleaks and SAST tools unavailable; dependency audit does not replace them. Live Neon, provider configuration, deployed migration ledger and role memberships are NOT VERIFIED. No real student data or secrets recorded.

## Resume point

Provide or create an isolated local/disposable PostgreSQL 16 instance (and restricted application/auth/service logins matching `.github/workflows/ci.yml`); verify the target before running migrations, record its ledger, then execute fresh install and supported upgrade tests. Install approved Gitleaks and Semgrep/CodeQL locally if available. First add direct SQL failing attack tests for S1-001 through S1-004, then implement small forward-only migration(s), focused positive/negative and concurrency tests, inspect all callers and grants, and rerun broad gates. Continue full inventories and independent adversarial, failure, self-review and edge-case cycles; re-test every protected journey. For live Neon, request owner-run read-only definition, ownership and role/ACL evidence, without credentials or customer data. Re-fetch master and inspect any changes before resuming.

## Staging-only acceptance after fixes and review

Use two synthetic schools and users covering all named roles; exercise active-school switching, direct list/detail/export/actions, guardian revoke/restore with sibling, staff role substitution, exams, finance, files, notifications and SMS with a provider sandbox/double; verify platform MFA and tenant separation. Check worker role ACLs and transaction-local identity cleanup. No real customer messages or payment/provider operations. Owner must separately verify deployed migration ledger, definitions, ownership and ACLs.

## 2026-12-03 — disposable PostgreSQL verification and candidate fixes

**Verdict remains NOT CLOSED.** `git fetch origin master` again returned bc1dddc1e0d14920db5b3a53e5b58aa3361d5398. Initial branch state was unchanged and this log was preserved. The database blocker was resolved locally without GitHub workflow changes: npm registry package `@embedded-postgres/linux-x64@16.16.0-beta.19` supplies PostgreSQL 16.16 binaries, unpacked under excluded `.cache/`; `initdb` created a new local cluster with synthetic-only trust authentication, process bound exclusively to `127.0.0.1:55432`. The local data directory contains only synthetic fixtures and no production credentials. `select version(), inet_server_addr(), inet_server_port(), current_database()` confirmed 16.16, loopback and the new cluster. No external provider calls were performed. No Neon project was available or contacted.

Database setup: `npm pack @embedded-postgres/linux-x64@16.16.0-beta.19 --silent`; extract under `.cache/pg-dist`, `node .cache/pg-dist/package/scripts/hydrate-symlinks.js`; `LD_LIBRARY_PATH=<package/native/lib> initdb -D <workspace/.cache/shuledesk-disposable-pg16> -U postgres -A trust --no-instructions`; start postgres via the process tool with `-h 127.0.0.1 -p 55432`. Created `shuledesk_section1_test` from template0 using the Node pg client. Applied `DATABASE_URL_UNPOOLED=postgres://postgres@127.0.0.1:55432/shuledesk_section1_test npm run migrate`: PASS, all 67 baseline migrations, ledger last entry `20261203000023_subscription_usage_integrity.sql`. Created synthetic NOINHERIT `shuledesk_app_test` and granted the four approved roles with SET true / INHERIT false, matching CI. No Production URL was used. Data and binary under `.cache/` are not deliverables and are not to be committed.

### Confirmed findings and test-first evidence

`tests/db/section1-tenant-boundaries.test.mjs` uses two independently created synthetic schools, distinct authenticated identities and a worker role, within a transaction rolled back after the test. Before fixes, `DATABASE_URL=<loopback disposable> node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs` failed all five tests: S1-001 A teacher read B exam by ID (`1 !== 0`); S1-002 an unauthorized cross-school fan-out returned normally (missing expected rejection); S1-003 cross-school subscription RPC returned normally (missing expected rejection); S1-004 revoked link was claimable (`1 !== 0`) and a previously claimed message passed `begin_sms_delivery` (`true !== false`). Thus these four original suspicions are **CONFIRMED on the fresh local baseline**, not claims about the actual Neon deployment.

* S1-001 CRITICAL: migration 68 replaces exam policy with row-school `my_role_keys(school_id)` plus existing results permission. Same-school teacher reads own exam; foreign ID and list return zero, suspended teacher loses access. Direct application DAL/browser flows not independently exercised.
* S1-002 HIGH: migration 68 adds `announcements.manage` revalidation before lookup/fan-out. School A teacher is denied for B; B owner succeeds and creates notifications. The test checks no state change after denial. An own-school low-privilege user and browser actions still require dedicated negative tests.
* S1-003 HIGH: migration 68 restricts canonical subscription check to an active school member or platform admin. Same-school member and platform-admin closed-school paths succeed; another school's ID is denied. `my_plan` and `usage_counts` cross-school calls are denied in the new test; `tests/db/quota-integrity.test.mjs` also verifies own/platform usage and concurrent reservations. The old platform test expected a closed-school owner to query B; it was strengthened to expect denial and verify the admin path instead. Migration 17 conditionally created the original function: **NEEDS-OWNER deployment gate** to compare actual function definition and ACL before migration 68 replaces it; custom deployed behavior must not be silently discarded.
* S1-004 HIGH: migration 69 filters inactive child-guardian links at SMS claim and rechecks/locks the link at delivery start. Direct worker-role tests cover revocation before claim and after claim, while the existing SMS suite covers legitimate claims, provider acceptance, stale claim and recovery with no real provider. A started provider request is irreversible; the start transaction is the linearization boundary. **Not fully verified:** no two-connection interleaving test or mocked actual `dispatchSmsOutbox` end-to-end test was added. Unclaimed revoked rows remain queued and can be claimed after relationship restoration; their reservation is retained while queued. Whether old messages should be cancelled permanently on revocation is an unresolved product/privacy requirement; do not describe this as a complete revocation fix. No claim is made for SMS already begun, or email workers.
* **S1-005 CRITICAL / CONFIRMED:** independent review of `20260101000011_examinations.sql:179–228` found authenticated SECURITY DEFINER `report_card` built child PII/results from caller-supplied school and child UUID without authorization. Added direct test with owner/guardian positive and foreign-school negative; before migration 70 the foreign call returned normally (missing expected rejection), after migration 70 the six focused tests pass. Migration 70 requires `results.view`, an active guardian link or the authorized student, and preserves the report JSON. Published results/ranking semantics and all role combinations require additional review.

### Verification after candidate migrations

* Fresh installation: created separate empty `shuledesk_section1_fresh` via local Node pg; `DATABASE_URL_UNPOOLED=<fresh loopback> npm run migrate`: PASS, 70 migrations. `DATABASE_URL=<fresh loopback> npm run test:migrations`: PASS, 39 baseline + 31 upgrade and repeatability; this script uses a new throwaway database and checks the settlement-token contract. It does **not** verify realistic populated migration-67-to-70 upgrade or operational locks/backfills.
* Initial `npm run test:migrations`: PASS (39 + 28 baseline). With 68: PASS (39 + 29). With 69: PASS (39 + 30). With 70: PASS (39 + 31).
* `node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs`: initially 0/5; after 68, 3/5 (SMS still failed); after 69, 5/5; added S1-005 test failed (5/6), after 70 PASS 6/6. Fixture-level checks only; not proof of all application pathways.
* After 69, focused `node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs tests/db/sms-dispatch.test.mjs tests/db/platform.test.mjs`: PASS 25/25. `npm run test:db` after 70: PASS 218/218, 0 skipped; baseline before new tests: PASS 212/212. After 68 it initially failed three cases, including a closed-school historical expectation corrected as above and both SMS tests; no pre-existing tests were skipped.
* `npm run check:rls` and `npm run audit:rls` on loopback PostgreSQL: PASS; the static audit covered 248 TS/TSX files and 431 table operations, not full authorization semantics. Limited catalog query: exams RLS enabled, FORCE false, owner local `postgres`; authenticated and all three worker roles have no SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB/REPLICATION. Local functions inspected (`my_plan`, `usage_counts`, `notify_announcement`, `check_school_subscription`, `my_role_keys`, `claim_sms_outbox`, `begin_sms_delivery`) are owned by local postgres, SECURITY DEFINER, fixed empty search_path; respective ACLs grant authenticated or sms_service as intended. This is not a full ACL/definer inventory. `node --import tsx --test tests/db/runtime-role-contract.test.mjs` with the restricted local runtime login: PASS 5/5 (approved memberships and cross-worker denials). Table owners and FORCE decisions outside examined objects remain unreviewed.
* `npm run typecheck`, `npm run lint`, `npm test`: PASS; 243 unit tests. `npm run test:auth` with synthetic local URLs: PASS 13/13; `npm run test:storage` initially failed because AUTH_DATABASE_URL was unset, then PASS 9/9 with the local fixture URL. `npm run build` with synthetic local URLs and build-only secret: PASS. Existing master hosted CI is historical, not a run for these candidate changes.
* Browser acceptance NOT RUN: Chromium absent, and the browser test harness requires a fresh fixture database and browser binaries. Actual application routes/actions, provider-mocked dispatch, race cases, complete role matrix and prior-fix journey coverage remain unverified. `npm run ci` not run (individual gates used instead). No new Gitleaks/Semgrep/CodeQL run; existing hosted scan only applies to prior master.

### Files changed / follow-up

Candidate forward-only migrations `20261203000024_tenant_rpc_and_exam_isolation.sql` (68), `20261203000025_sms_guardian_delivery_authorization.sql` (69), `20261203000026_report_card_authorization.sql` (70); new adversarial `tests/db/section1-tenant-boundaries.test.mjs`; `tests/db/platform.test.mjs` adjusts the closed-school expectation and retains platform coverage; `docs/remediation/FEATURE_PRESERVATION_REGISTER.md` records migration protection; this log records evidence. Changes are pending review and are not a deployment recommendation.

Next: add genuine two-connection revocation/claim/start interleavings and mocked actual dispatcher/provider test; decide revoked queued-message disposition on restoration; test active sibling and same-school unauthorized roles, direct routes and every requested role; examine migrations 68–70 for drift and populated upgrade; catalog remaining SECURITY DEFINER functions, tables, policies, FK bindings, owners, role grants and all app entry points; independently re-review. Run browser E2E and full-history scans in CI or another disposable environment. A clean closure still requires full matrices, at least three full cycles, two consecutive clean cycles, all protected journeys and the outstanding gates. Live Neon was not requested or accessed; **non-production Neon role and ACL checks BLOCKED**. Owner may provision a completely new empty Neon project, separately from production and without customer data, with isolated migration/auth/runtime roles; owner should run repository read-only preflights and direct catalog queries against that project with credentials supplied only through its own environment, never chat, and compare `pg_get_functiondef`, ACLs, role membership SET/INHERIT/ADMIN and role ownership to this local baseline. No production credentials, customer files or real deliveries should be used.

## 2026-12-03 — further adversarial and concurrency review

Baseline rechecked at 20:34:46 UTC: master `bc1dddc1e0d14920db5b3a53e5b58aa3361d5398`, assigned branch HEAD same, earlier uncommitted work preserved. This is additional targeted review, **not** a completed full-section cycle. The entire section has not been reviewed line by line; 105 authenticated SECURITY DEFINER functions exist in the local catalog. A heuristic search for bodies without direct identity/authorization helper references returned seven candidates; manual inspection of `can_view_invoice`, `can_view_payment`, `is_system_role`, `platform_order_config`, `would_remove_last_owner`, and two token-bound settlement functions is not a complete ACL/function audit. Other privileged functions, indirect helpers, routes, DALs, policy joins and worker paths remain to be examined.

### Additional confirmed findings

* **S1-006 HIGH / CONFIRMED**: `notifications_select` and `notifications_update` in migration 66 check recipient identity and message link but not active school membership for non-message notifications. `src/dal/notifications.ts` deliberately lists across schools and `markRead` uses `getCtx` rather than `requireSchool`; a stale signed-in suspended/removed member can read school notification content and mark it read, despite loss of membership. Failing regression on local database before fix: active member reads a synthetic announcement notification; after membership suspension, direct authenticated SELECT returned one row instead of zero (`1 !== 0`). Migration `20261203000027_notification_membership_isolation.sql` (71) adds `is_school_member` to both policies while retaining the existing active guardian-link condition and read_at-only column grant. After fix the same test denies SELECT and UPDATE; active recipient remains allowed. Separate suspended guardian outbox test passes both before and after: joined table policies already denied that tested case. More coverage is needed for school suspension, sibling links and other notification types.
* **S1-007 HIGH / CONFIRMED**: `platform_order_config(text)` (migration `20261130000007_settlement_security_and_lifecycle.sql`) is SECURITY DEFINER and authenticated-executable but had no school authorization; a user with a known/guessed other-school order reference could retrieve school UUID, invoice UUID, amount, currency, status and provider transaction details. No current application call was found by `rg`, but direct RPC is granted and order references have only eight hex digits after a date prefix in historical creation paths. Synthetic B order tested: B owner and platform admin can retrieve it; A owner received B's details before fix. Migration `20261203000028_platform_order_visibility.sql` (72) applies the existing checkout-order policy boundary (`settings.manage` for that school or platform admin), returning null for both foreign and nonexistent references. After fix cross-school and same-school parent without settings permission return null, B owner and platform admin succeed. Actual live definition and ACL remain unverified; no provider invoked.
* **S1-008 MEDIUM / CONFIRMED**: `set_exam_status` initially fetched and described exam state before checking permissions, allowing direct RPC callers with B identifiers to distinguish an existing draft from missing records and infer state. Before fix an A teacher's direct call on B returned `The exam is already draft` instead of permission denied. Migration `20261203000029_exam_status_rpc_authorization.sql` (73) checks for either relevant permission in the specified school before the fetch, retaining the transition-specific permission checks. Cross-school existing and random IDs now return permission denied; same-school owner successfully transitions draft to pending.

### SMS concurrency evidence and remaining boundaries

`tests/db/sms-revocation-concurrency.test.mjs` creates a uniquely named disposable database on a loopback-only PostgreSQL server, migrates it, inserts synthetic rows, and drops that exact database in `finally`. Two real connections exercise an uncommitted link revocation versus `sms_service.begin_sms_delivery`: `pg_blocking_pids` confirms the worker blocks on the link; revocation commits first; delivery start returns false and row is failed without `delivery_started_at`. Focused command `DATABASE_URL=<loopback> node --import tsx --test tests/db/sms-revocation-concurrency.test.mjs`: PASS 1/1. No provider called. This does not prove the reverse ordering, claim-time racing, actual application dispatch/provider invocation, or permanently cancelling already queued messages across restoration. The external I/O boundary remains as recorded above. The first exploratory version used a committed synthetic fixture in the already disposable test database whose school could not be deleted because of restrict/immutable relationships; the permanent test was changed to use a self-contained throwaway database. No customer data involved.

### Commands / actual outcomes

* Direct baseline run after adding S1-006: FAIL, suspended member read one row; after migration 71 focused tests PASS. Suspended outbox test PASS before fix.
* Direct baseline run after adding S1-007: FAIL, A user received synthetic B order JSON; after migration 72 PASS.
* Direct baseline run after adding S1-008: FAIL, exception disclosed `The exam is already draft`; after migration 73 PASS. Final `node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs`: PASS 10/10 before the subsequent same-school low-privilege test assertion, which was included in the later full DB suite.
* `npm run test:db` after 71–72 initially FAIL 220/221: pre-existing timetable concurrency test reported an unhandled rejection (`teacher already has an overlapping slot`, SQLSTATE 23505) while another migration verification command ran in parallel. Immediate isolated rerun PASS 221/221. No test was skipped or weakened; the scheduling-sensitive test remains a reliability concern. After 73 and the additional SMS test, `npm run test:db` PASS 223/223, including new assertions, with no skipped tests.
* `npm run test:migrations`: PASS 39 prerequisite/base + 34 upgrade migrations, idempotent rerun; existing fresh fixture upgraded by migrations 71–73 and then rerun applied zero. The separate disposable SMS race database also ran all 73 migrations from empty. Populated upgrade, lock impact and unknown deployed function drift still need verification.
* `npm run typecheck`, `npm run lint`, `npm test`: PASS, 243 unit tests. `npm run check:rls`, `npm run audit:rls`: PASS on local disposable PostgreSQL. Restricted runtime role contract: PASS 5/5. These tools cannot establish full authorization coverage.
* `git diff --check` PASS for tracked changes. `git diff --no-index --check /dev/null <new file>` produced no whitespace diagnostics but exits 1 for different files. No commit, push or PR. Changes remain draft on assigned branch.

**Still NOT CLOSED.** Browser E2E, application-pathway and provider-double verification, non-production Neon configuration, comprehensive inventories/matrices, all requested roles, independent full re-review, and the multi-cycle exit criteria remain outstanding. No deployment or real provider delivery was performed. Do not infer that all Critical/High defects have been found or corrected from these targeted passes.
* Follow-up same-school low-privilege fan-out test added after the full suite: parent in A denied for A announcement with unchanged notification count. `DATABASE_URL=<loopback> node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs tests/db/sms-revocation-concurrency.test.mjs`: PASS 11/11. The full DB suite was not rerun after this last test-only addition.

## 2026-12-03 continuation after PR #23

PR #23 was merged by the user as `151b2957fd3c4b4803bd249705ea2fcac5828a6a`; assigned branch was fast-forwarded to that commit, without switching branches. `gh pr checks 23` showed all listed checks passing, including browser acceptance and hosted security checks, for that merged candidate—not for migration 74 below. Section 1 was not closed by that merge. Actual non-production Neon role/ACL behavior remains BLOCKED; no deployment or production access was performed.

### S1-009 — HIGH, confirmed locally: portal users could directly read unpublished marks

A focused review of exam-result RLS and report-card visibility identified a mismatch: the direct `exam_results` select policy admitted linked portal users without requiring published exams or current rows, whereas `report_card` returns published, current results. A test was added first to `tests/db/section1-tenant-boundaries.test.mjs`; `DATABASE_URL=<local synthetic postgres> node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs` FAIL 10/11: linked parent read the draft row (1 instead of 0). This is direct database evidence, not a claim about a live deployment. Migration 74 `20261203000030_published_results_portal_isolation.sql` adds a fixed-search-path SECURITY DEFINER boolean predicate restricted to authenticated users and requires published/current linked results for portal access; it preserves staff `results.view` access and allows the published exam header necessary for portal joins. Focused suite PASS 11/11 afterward, including staff historical access, parent and student linked access, denial of old and unlinked-child rows, parent join and revocation. Tests use synthetic fixtures and rollback. The helper's catalog ownership/ACL and behavior across all roles and deployment environments still need independent verification. Browser portal journey is NOT VERIFIED after this change.

### Additional review lead

`studentGuardians` calls `assertStudentOperation(..., 'guardians')`, requiring `guardians.manage` for staff, while the student profile invokes it on overview and guardians tabs for `students.view` users. Historical guardian RLS permits staff with `students.view`; teacher/accountant role and actual rendered journeys still need a reproducible application-path test. This is a possible functional regression, not yet a confirmed finding; do not broaden access solely on this observation. A separate student-ID action file appears unused and has questionable permission/insert logic; reachability remains unverified.

### Latest local commands and outcomes

* `DATABASE_URL_UNPOOLED=<local synthetic postgres> npm run migrate`: PASS, migration 74 applied to previously migrated test DB.
* `DATABASE_URL=<local synthetic postgres> npm run test:migrations`: PASS, 39 prerequisite/base + 35 upgrade migrations and idempotent rerun, on script-created disposable DB; realistic populated upgrade and operational locks NOT VERIFIED.
* First `npm run test:db` with only DATABASE_URL configured: FAIL (219 passed, one test file failed to initialize because RUNTIME_DATABASE_URL was missing). First `npm run check:rls` and `npm run audit:rls`: FAIL due missing DB_APP_ROLE. These were environment-setup errors, not passing gates.
* Repeated with DATABASE_URL and DATABASE_URL_UNPOOLED pointing to `postgres://postgres@127.0.0.1:55432/shuledesk_section1_test`, RUNTIME_DATABASE_URL pointing to `postgres://shuledesk_app_test@127.0.0.1:55432/shuledesk_section1_test`, DB_APP_ROLE=authenticated: `npm run test:db` PASS 224/224; `npm run check:rls` PASS; `npm run audit:rls` PASS. Local trust auth is disposable-only. No provider was contacted. Static/catalog checks do not establish complete authorization coverage.

**NOT CLOSED.** This was another targeted pass, not a full line-by-line audit or a clean full review cycle. Next: independently review migration 74 (especially definer ownership/ACL, role matrix and portal journey), reproduce or disprove the student profile mismatch, test actual mocked dispatcher and remaining race orderings, complete the specified inventories and attack scenarios, populated upgrade and independent cycles. Obtain separate empty non-production Neon verification and decide revoked queued-message restoration behavior with owner. New migration/test changes remain uncommitted and no new PR is requested or opened.

## 2026-12-03 re-baseline and further targeted verification

* `git fetch origin master` resolved **c008c960adfe880b8442cfc244a48e0d96eddd4f**, newer than the previous `151b295`. `git log`/`git diff --name-status HEAD origin/master` showed one intervening commit touching only `package-lock.json`; `git merge --ff-only origin/master` fast-forwarded the assigned branch while retaining uncommitted work. `npm ci` PASS (481 audited, 0 vulnerabilities). `gh pr view 22 --json state,mergeCommit,title`: MERGED at `bc1dddc1e0d14920db5b3a53e5b58aa3361d5398`; migrations `20261203000022_guardian_communication_revocation.sql` and `20261203000023_subscription_usage_integrity.sql` are present, not recreated.
* Added synthetic active-sibling regression to `tests/db/section1-tenant-boundaries.test.mjs`: both child records, outbox entries and child-specific notifications visible before revocation; revoked child's rows and notification UPDATE denied while active sibling remains visible/read-updatable; restoration restores student visibility. Focused suite PASS 12/12. This covers the specified sibling relationship locally, not every child-owned table or application route.
* Added `tests/db/sms-dispatch-revocation-app.test.mjs`: migrations and synthetic fixtures in a newly created loopback-only database, torn down with `DROP DATABASE ... WITH (FORCE)`; actual `dispatchSmsOutbox` runs under restricted `shuledesk_app_test`/`sms_service`. Global fetch is replaced with a provider double before dispatcher import; no network request to a real SMS provider. A revoked-before-claim message produces no provider call. A deterministic worker-query interception commits revocation after claim and immediately before `begin_sms_delivery`: no provider call, failed row and null delivery start. A restored, newly queued authorized message reaches the double once and is marked **accepted** (provider acceptance, not handset delivery). First test execution FAIL from incorrect test expectation of `sent` rather than actual `accepted`; corrected expectation, standalone PASS and full DB suite PASS. This deterministic interception supplements but is not a two-transaction concurrency test for both orderings; previous real race remains recorded above. Dispatcher logs the revoked claim as a generic database-report failure, an observability issue not assessed as a security finding.
* Added schema-only catalog capture `scripts/section1-catalog-snapshot.mjs` and `docs/audit-loop/SECTION-1-CATALOG.local.json`; script refuses non-loopback and non-Section-1-named targets, reads PostgreSQL catalog metadata only. Captured 105 relations, 706 constraints, 156 policies, 235 functions (172 security definer), 92 non-internal triggers, seven selected roles and four memberships. Contains definitions, owners, raw ACLs, RLS/FORCE flags, predicates and FK definitions; all entries remain UNCLASSIFIED/UNREVIEWED unless individually analyzed. It is NOT the complete requested matrix, has no independent intent classification, storage object namespace inventory or exhaustive external/deployed ACL verification. Default/null ACLs require PostgreSQL default privilege interpretation; role snapshot is selective, not a full transitive grant review. Migration 74 helper locally is `postgres` owned, SECURITY DEFINER, empty search_path, execute only `postgres` and `authenticated` per ACL. Added checks denying anonymous and SMS role execution and an unlinked child; focused suite PASS 12/12. Local owner bypass is not evidence of actual Neon ownership.
* Latest `npm run test:migrations`: PASS 39 + 35 and idempotency. `npm run test:db`: PASS 226/226 with zero skips, prior to final ACL assertions (focused rerun above includes those). `npm run check:rls`, `npm run audit:rls`, `npm run typecheck`, `npm run lint`, `npm test` (243/243), `npm run build`: PASS. `npm run test:auth` and `npm run test:storage` initially FAIL due missing APP_URL (health also returned 503); rerun with synthetic APP_URL and BETTER_AUTH_SECRET, loopback app/auth URLs and DB_APP_ROLE=authenticated: PASS 13/13 and 9/9 respectively. Local only; no production environment touched.
* Browser E2E for current changes BLOCKED: no Chromium binary in the local Playwright cache; harness needs a separate fresh synthetic DB, and this sandbox's outbound host allowlist does not include the browser download hosts. The prior PR #23 browser CI passed for that earlier commit, not for migration 74. Non-production Neon role/ACL checks remain BLOCKED. The complete action/route/DAL matrix, all RPC attacks, full per-cycle protected-feature checks, independent review, populated upgrade, queued-message restoration decision and mandated clean cycles remain unfinished. Prior PR CI and targeted passes do not close these gates.

**Section 1 NOT CLOSED.** Continue Section 1 only. No PR opened, no deployment, and new work is uncommitted on the assigned branch.
* Additional focused two-school tests: teacher in A with a separate unprivileged active B membership retains A exam access but gains neither B `results.view` nor B exam visibility; suspending A removes A permission/access. Foreign B role passed to A `add_school_member` and B membership passed to A `set_membership_status` are denied; B membership remains active. `DATABASE_URL=<local synthetic> node --import tsx --test tests/db/section1-tenant-boundaries.test.mjs`: PASS 14/14. This is direct database coverage, not proof of browser active-school switching or every role mutation. Full DB suite 226/226 reported above predates these two test-only additions.

## Repeat audit cycle R1 — 2026-12-03

Re-baseline: `origin/master` still `c008c960adfe880b8442cfc244a48e0d96eddd4f` (no new upstream commits since the previous cycle); branch `arena/d5b46d4e-new-school-management-saas-dev` fast-forwarded earlier and unchanged. Migrations 74–78 below are new, forward-only and uncommitted.

### New confirmed findings this cycle (all reproduced before fixing)

| ID | Severity | Finding | Evidence |
| --- | --- | --- | --- |
| S1-010 | Medium | `set_student_status`/`update_student` distinguish a foreign student id (`42501`) from an absent one (`P0002 Student not found`), an id-enumeration oracle for a signed-in member of another school. | test "student mutation RPCs do not disclose whether foreign student IDs exist": FAIL before, PASS after; direct SQL probe printed `foreign 42501 Permission denied` vs `missing P0002 Student not found`. |
| S1-011 | Medium | `update_guardian`, `set_student_guardian_active`, `set_guardian_relationship`, `change_member_role`, `remove_member` leak the same existence signal (`Guardian not found`/`Guardian link not found`/`Member not found`). | test "guardian and member mutation RPCs do not reveal foreign record existence": FAIL (5/5 differences) before, PASS after, including positive same-school update/role-change/removal. |
| S1-012 | Medium | `auto_invoice_runs` is a global operational log with **no RLS and a SELECT grant to `authenticated`**: every signed-in user of every school can read cross-tenant job telemetry (school counts, failures, error text). | test "global job logs are not readable by ordinary tenants or anonymous callers": FAIL before, PASS after. Catalog query listed it as the only table with RLS off but authenticated privileges. |
| S1-013 | Medium | `_adjust_capacity` (migration 67) enforces plan maxima only on `ON CONFLICT DO UPDATE`: a school with no `school_plan_usage` row bypasses the cap on its first active student/staff. Reproduced with a plan of `max_students=1` (first insert accepted, second rejected) and, more importantly, when `_plan_internal` resolves to no active plan: the first student/staff insert **succeeds** and only the second is rejected. | tests in `tests/db/quota-integrity.test.mjs`: "schools without a usage row are still bounded by their plan's student limit" and "a school whose plan is no longer active cannot gain a first student or staff member" (FAIL before, PASS after). |

No new Critical or High finding in this cycle: all four are bounded Medium confidentiality/commercial-control defects; none crosses a tenant data boundary with customer records.

### Migrations added (forward-only, uncommitted)

| File | Purpose |
| --- | --- |
| `20261203000031_student_rpc_error_isolation.sql` | `set_student_status`/`update_student` raise a uniform `42501 Permission denied` for absent ids (S1-010). |
| `20261203000032_guardian_member_rpc_error_isolation.sql` | same uniform denial for the five guardian/member RPCs (S1-011). |
| `20261203000033_inactive_plan_capacity.sql` | `_adjust_capacity` rejects capacity when `_plan_internal` finds no active plan, instead of relying on the ON CONFLICT branch (S1-013). |
| `20261203000034_auto_invoice_runs_isolation.sql` | enables RLS on `auto_invoice_runs` and revokes `authenticated`/`anon` access (S1-012). |

### Gates re-run in this cycle

- `npm run test:db` with `DATABASE_URL`, `RUNTIME_DATABASE_URL=postgres://shuledesk_app_test@127.0.0.1:55432/shuledesk_section1_test`, `DB_APP_ROLE=authenticated`: PASS 232/232 mid-cycle, and PASS **237/237** after the last three test blocks were added (was 226/226 in the previous cycle).
- Focused `tests/db/section1-tenant-boundaries.test.mjs`: PASS 21/21, `tests/db/quota-integrity.test.mjs`: PASS 6/6.
- `npm run test:migrations`: PASS `39 prerequisite/base + 39 upgrade, canonical contract, idempotent re-run` (39 = 35 existing + migrations 74–78).
- `npm run check:rls` and `npm run audit:rls` (with `DB_APP_ROLE=authenticated`): PASS. First run of each FAILED only because `DB_APP_ROLE` was unset in the shell — recorded, then rerun configured.
- `npm run typecheck`, `npm run lint`, `npm test` (243/243): PASS.
- `npm run build`: FAIL with no env (`AUTH_DATABASE_URL is required`), FAIL with a same-login synthetic URL (`AUTH_DATABASE_URL must use a dedicated database role in production`), PASS with `AUTH_DATABASE_URL=postgres://better_auth_runtime:build-only@…` + `DB_APP_ROLE=authenticated` + build-only secret + `APP_URL=https://example.invalid`. Retained to show the production guard works.
- `npm run test:db` with `DB_APP_ROLE=authenticated` and a *wrong* runtime login (`app_runtime`) FAILED 6 tests (runtime-role contract + dispatcher): the checked-in contract requires the CI login `shuledesk_app_test`; recorded as an operator/setup requirement, not a product defect.

### Negative/positive re-checks added this cycle

- School owner/platform separation: an owner cannot call `platform_overview`, `platform_list_schools`, `platform_school_detail`, `platform_set_school_status`, `write_platform_audit` (all `Platform administrator access required`); a human cannot insert into `platform_admins`; the platform admin's own calls still work (PASS).
- `anon` has no EXECUTE on settlement/worker functions and cannot log in (PASS).
- Low-privilege teacher cannot `create_platform_checkout` or `record_platform_payment`, invoice stays `issued`, owner positive control can (PASS).
- Upload/link helpers: foreign-school reservation is refused, only the reserving user can release, own-school reserve/release round-trip works (PASS).
- Table-level sweep of the local catalog: the only authenticated-writable table without RLS was `auto_invoice_runs` (now fixed); `attendance_records`, `attendance_sessions`, `exam_results`, `message_outbox`, `ticket_replies` grant no UPDATE/DELETE to `authenticated` and their INSERT policies were exercised from an unprivileged account (`exam_results`, `message_outbox`, `ticket_replies` refused with RLS `42501`).

### Clean-cycle accounting

Cycle R1 closed with **four new Medium findings** (S1-010 … S1-013) and therefore does **not** count as one of the two required consecutive cycles with no new Critical/High/Medium findings. Zero Critical and zero High findings were raised in this cycle. Two clean consecutive independent cycles remain outstanding, plus the independent re-review and the separate non-production Neon role/ACL validation.

### Still open (unchanged from previous cycles)

Browser E2E (no Chromium, download hosts blocked), non-production Neon role/ACL validation, populated-upgrade run, complete object/route/DAL/action matrices, remaining SECURITY DEFINER review for platform billing (`record_platform_payment`/`sync_platform_checkout` inside/outside-transaction calls), deployed-definition drift for migrations 68–78, and two consecutive clean independent cycles. Section 1 remains **NOT CLOSED**.

## Repeat audit cycles R2–R5 — 2026-12-03 (close-out attempt)

Re-baseline: `origin/master` `c008c960adfe880b8442cfc244a48e0d96eddd4f` unchanged; branch `arena/d5b46d4e-new-school-management-saas-dev` unchanged. Migrations 79–84 below are new, forward-only and uncommitted, alongside 74–78 from R1. Nothing was committed, pushed, deployed or pointed at production, and no provider was called.

### New confirmed findings (reproduced before the fix)

| ID | Severity | Finding | Evidence |
| --- | --- | --- | --- |
| S1-014 | High | `record_payment()` decided a payment was "Confirmed by the payment gateway" from the **client-supplied** `idempotency_key` prefix `gwo:`. Any member holding only `finance.record_payment` could mint a payment shown as gateway-verified on the finance screens, bypassing the maker–checker rule that `verify_payment()` enforces. | Direct SQL before fix: `record_payment(..., 'gwo:forged-order-123')` → `payment_verifications.note = 'Confirmed by the payment gateway'` while `select count(*) from gateway_orders where order_id='forged-order-123'` → `0`. After migration 79 the same write raises `22023 Unknown gateway settlement for this order`; a genuine settlement-token payment still records provenance. Test: `tests/db/section1-cycle-r4.test.mjs` — "a client-supplied gateway key cannot forge payment verification". |
| S1-015 | High | A holder of `finance.record_payment` could void **any** issued invoice of the school — including one that already carries confirmed payments, or one with an active installment plan — destroying the payment/plan history the finance screens depend on. | Before fix: after a `150 000` payment the same actor voided the invoice (`status 'void'`), leaving allocations pointing at a void invoice. After migration 80 `void_invoice` raises `55000` ("has payments"/"active installment plan") and the same actor can still void a clean invoice. Test: "void_invoice refuses invoices with payment history or an open plan". |
| S1-016 | Medium | `support_tickets` rows are per-school but ownership was never modelled: the update policy only checked `is_school_member`, so **any** member (including a permission-free parent) could rewrite or close another member's ticket, and school-side replies did not record their author. | Before fix a parent rewrote the owner's ticket subject and closed it (2 rows updated). After migration 81 the same updates affect 0 rows and raise `42501`, staff with `support.manage` still work, and every new school-side reply carries its author. Test: "members cannot rewrite or close another member's support ticket". |
| S1-017 | High | `check_school_subscription(p_school)` is SECURITY DEFINER, executable by **any** authenticated member and it **writes** (advances `status` to `past_due`/`suspended`). `src/lib/context.ts` calls it on every page load, so the write sits on the normal read path — but the function itself never checked a billing permission, letting any member drive another school's billing state. | Before fix: a parent of school A called it for school B and B's subscription moved to `past_due` (returned `past_due`, row changed). After migration 82 the function requires platform administration or own-school membership **and** performs no state transition for tenants; the same call for a foreign school raises `42501`. Test: "subscription state can only be advanced by the platform, never by a tenant". |
| S1-018 | High | Two membership-granting holes: (a) `link_portal_account(p_school,p_kind,p_record,p_email)` attached an **existing** account to a guardian/student record from an owner-typed address — no consent, no token — and the linked stranger could then read the child; (b) `claim_guardian_invitation()` re-activated **any** non-active membership, so a suspended/removed accountant holding a guardian link could mint a guardian invitation, claim it and switch their staff membership back to active. | (a) Before fix: owner linked `stranger@…`, `link_ok true`, `guardians.user_id = stranger`, stranger read the child (`count(*) = 1`). After migration 83 the link raises `42501` until that account has claimed an invitation for that school; the consented path still works. (b) Before fix: suspended accountant claimed → membership `active`, roles `[accountant, parent]`. After 83 the claim raises `42501` and the membership stays suspended. Tests: "a portal account can only be linked with the account holder's consent", "a guardian invitation cannot restore a suspended staff membership". |
| S1-019 | High | `adjust_invoice()` accepted an unlimited number of manual `penalty` increases on the same invoice, and `create_installment_plan()`/`cancel_installment_plan()` sized plans from `invoices.total_amount` without looking at what had already been paid — so a plan could bill a parent twice for money already received. | Before fix on a `TZS 100 000` invoice: three penalties of `100 000` each accepted (`total_amount 400 000`, `600 000`, `700 000`); after a `60 000` payment a plan was built for the full `700 000`. After migration 84 penalties are capped relative to the principal (later increases raise `22023`) and plan creation/cancellation freezes once a payment exists. Test: "manual penalties are bounded and an installment plan freezes once paid". |

No Critical finding was raised in R2–R5. All six are bounded commercial-control / confidentiality defects in authenticated code paths; none crosses a tenant boundary with customer content, and each is fixed forward-only with a positive-path control.

### Migrations added (forward-only, uncommitted)

| File | Purpose |
| --- | --- |
| `20261203000035_gateway_provenance_verification.sql` | replaces the `gwo:` string prefix with real provenance: a `payments` AFTER INSERT trigger accepts gateway confirmation only for an unconsumed settlement token matching the order, amount and currency, and binds it to the payment (S1-014). |
| `20261203000036_void_and_plan_payment_history.sql` | `void_invoice` refuses invoices with confirmed payments or an open installment plan; adjustments and plan rebuilds keep the payment history readable (S1-015). |
| `20261203000037_ticket_ownership_and_reply_authorship.sql` | models ticket ownership; only the reporter or `support.manage` may update/close, and replies record their author (S1-016). |
| `20261203000038_subscription_state_read_only.sql` | `check_school_subscription` becomes read-only for tenants; only platform administration can advance billing state (S1-017). |
| `20261203000039_portal_link_consent.sql` | typed-address linking requires a claimed invitation, and a guardian claim can never revive a staff membership (S1-018). |
| `20261203000040_penalty_cap_and_plan_freeze.sql` | caps repeated manual penalties and freezes installment plans once money has been received (S1-019). |

Also added in this cycle (non-finding, evidence infrastructure): `tests/db/section1-acceptance.test.mjs` (the seven-row acceptance map), `scripts/verify-migration-populated-upgrade.mjs` (`npm run test:migrations:populated`), `scripts/verify-neon-runtime-acl.mts` (`npm run verify:neon-runtime`), and `tests/db/sms-revocation-dispatch-order.test.mjs` (the reverse SMS race ordering).

### Gates re-run after R2–R5

- `npm run test:db` (with `DATABASE_URL`, `RUNTIME_DATABASE_URL=postgres://shuledesk_app_test@…`, `DB_APP_ROLE=authenticated`): **PASS 265/265**, zero skipped. Was 237/237 at R1 close.
- `tests/db/section1-acceptance.test.mjs`: **PASS 20/20** — one `describe` block per user evidence row (see `docs/audit-loop/SECTION-1-SUCCESS-REPORT.md`).
- `npm run test:migrations`: PASS `39 prerequisite/base + 45 upgrade`, canonical contract, idempotent re-run.
- `npm run test:migrations:populated`: **PASS** — populated and adversarial upgrade: 2 scenarios, 13 row classes preserved, 8 post-upgrade invariants.
- `npm run check:rls`: PASS. `npm run audit:rls`: PASS ("No application table operation depends on bypassing RLS for role authenticated").
- `npm run typecheck`: clean. `npm run lint`: clean. `npm test`: **243/243**. `npm run build`: PASS (`NODE_ENV=production`, https `APP_URL`).
- `npm run test:auth`: **13/13** (requires `APP_URL=https://example.invalid`). `npm run test:storage`: **9/9** (also requires `AUTH_DATABASE_URL`).
- `npm run verify:neon-runtime` against the local disposable server: correctly **refuses**, printing `not_a_hosted_neon_endpoint` (exit 2). Its logic was exercised with the lab switch and returned `lab_only_not_neon`, never `verified`.

### Environment errors encountered (recorded, not product defects)

- `npm run test:db` without `RUNTIME_DATABASE_URL` fails to initialise the runtime contract file; `npm run check:rls`/`audit:rls` exit 1 without `DB_APP_ROLE`; `npm run test:storage` requires `AUTH_DATABASE_URL`; `npm run test:auth` returns `403 INVALID_ORIGIN` unless `APP_URL` equals the hardcoded `https://example.invalid` origin. Each was rerun fully configured and passed.
- Two acceptance assertions initially failed for harness reasons, not product reasons: a foreign INSERT under RLS raises `42501` rather than returning `rowCount 0`, and a second connection cannot see fixtures created inside the first connection's open transaction (a passing `foreign = 0` there would have been a false positive). Both were corrected to assert the real, stronger behaviour; no assertion was weakened.

### Assessment of the user's seven evidence rows

| Evidence row | Status |
| --- | --- |
| Examination isolation | Covered locally — compiled and passing. |
| Announcement authorization | Covered locally — compiled and passing. |
| Subscription isolation | Covered locally — compiled and passing. |
| Guardian revocation | Covered locally — compiled and passing, including both concurrency orderings. |
| Database security (RLS, grants, function ACLs, memberships) | Covered locally — compiled and passing. |
| Migration safety (fresh + supported upgrade) | Covered locally — empty and populated/adversarial upgrade both pass. |
| Neon runtime security (real non-production Neon role/ACL check) | **NOT MET.** No Neon endpoint, branch or runtime login was available to this session and none was invented; `npm run verify:neon-runtime` refuses non-Neon targets by design. |

### Clean-cycle accounting

Six new findings were reproduced across R2–R4 (S1-014 … S1-019 above) and migration 84 was added in R4; R5 added no new finding — its work was the independent, outside-in `tests/db/section1-acceptance.test.mjs` map, the populated/adversarial upgrade proof and the reverse SMS race test. No two *consecutive* cycles are yet free of new Critical/High/Medium findings, because R4 (the last cycle that added a migration) found S1-019. Section 1 remains **NOT CLOSED** on that criterion and on the Neon row.

### Still open

Real non-production Neon role/ACL run (owner supplies `RUNTIME_DATABASE_URL` + `DATABASE_TARGET_FINGERPRINT` to `npm run verify:neon-runtime`), browser E2E (no Chromium in this sandbox and the download hosts are not allowlisted), complete object/route/DAL/action matrices, full SECURITY DEFINER sweep beyond the functions named in the catalog snapshot, deployed-definition drift for migrations 68–84, and two consecutive clean independent cycles. Section 1 remains **NOT CLOSED**.

## PR #24 merged, R6 delivered as PR #25 — 2026-12-03

PR #24 was merged to `master` (`3cc35d8`) while cycle R6 was being verified, so the R6 commit (`7d0b04a`) landed after that merge and carries its own review: **PR #25** (`arena/d5b46d4e-new-school-management-saas-dev` → `master`), 5 files, +702/−6, `MERGEABLE`/`CLEAN`, **9 of 9 checks green** (Quality, Database and identity, Production browser acceptance, Production build, Security and repository policy, Required checks, Vercel, Vercel Preview Comments, CodeRabbit). Migration numbering was re-listed against the new `master` first: it ends at `…040`, so `…041` does not collide. PR #25 is **not** merged by this session; it is left for review.

## PR #24 opened — 2026-12-03

The user asked for the branch to be opened as a pull request. PR **#24** (`arena/d5b46d4e-new-school-management-saas-dev` → `master`), one commit, 33 files, +15 009/−35, is open at https://github.com/qountau/new-school-management-saas-development/pull/24. Section 1 remains **NOT CLOSED**; this is a review artefact, not a closure.

All nine checks on the head commit pass: Quality, Database and identity, Production browser acceptance, Production build, Security and repository policy, Required checks, Vercel, Vercel Preview Comments, CodeRabbit.

Two CI failures were hit and fixed before the branch was green, and both are recorded because neither was a product defect:

1. **Security and repository policy — gitleaks, first run.** The scanner reported leaks in `docs/audit-loop/SECTION-1-CATALOG.local.json`. Those are **false positives**: the generated snapshot reproduces raw PostgreSQL ACL strings such as `authenticated=arwd/postgres`, and the `generic-api-key` entropy heuristic reads `role=privileges/owner` as `key=value`. `.gitleaks.toml` now extends the default ruleset and allowlists only that one generated file, with the reasoning in the file. Source, migrations, scripts, tests and docs remain fully scanned.
2. **The one genuine match** was a test fixture in `tests/db/section1-cycle-r4.test.mjs` that hardcoded gateway credentials (`whsec-r4-123456`). They are now generated per run; the fixture is reproducible without storing a usable-looking secret. No allowlist entry was used for it.

Because the gitleaks action scans `firstPRCommit^..head`, the first run's blob kept failing even after the fix in a later commit. The branch was therefore squashed to the single commit it was meant to be (`git reset --soft` from `c008c96` + re-commit + `--force-with-lease`), which also removed the branch-created `gitleaksignore` need entirely. Nothing was merged or rewritten on `master`.

The gitleaks binary could not be downloaded in this sandbox (the release host is not reachable), so verification used the action's own command line (`detect --redact -v --log-opts=--no-merges --first-parent <base>^..<head>`, read from `gitleaks-action/src/gitleaks.js`) combined with a re-implementation of the `generic-api-key` rule — regex, entropy threshold, per-rule allowlist and stopwords — fetched from the upstream `config/gitleaks.toml`. That evaluator reports **0** findings on `origin/master` (a tree whose pipeline passes, which calibrates it) and **0** on the branch tip with the new allowlist in force.

Test evidence after the fixture change: `tests/db/section1-cycle-r4.test.mjs` still passes 7/7. No gate was weakened, skipped or removed.

## Audit cycle R6 — 2026-12-03 (examination integrity)

The user asked for another audit cycle that surfaces **new** critical/high-impact defects while keeping every previous fix in force. Nothing was committed to `master`, deployed or pointed at production; every probe ran inside a transaction that was rolled back against the local disposable PostgreSQL 16.16 cluster (`shuledesk_section1_test`), and the shipped proof is a fixture-based regression file plus a forward-only migration.

### New confirmed finding

| ID | Severity | Finding | Evidence |
| --- | --- | --- | --- |
| S1-020 | **Critical** | The entire examinations batch was enforced **only** inside `enter_exam_marks()` / `set_exam_status()`. `exam_results` and `exams` are INSERT/UPDATE-granted to `authenticated`, and their RLS policies only checked "holds `results.enter_marks`" and "the actor column is me" — no exam-status condition, no range check, no trigger. Any marks clerk could therefore bypass the RPCs with a direct PostgREST/Supabase call and **forge published results**. | Reproduced as a teacher holding only `results.enter_marks` + `results.view` on a `published` exam: (a) a direct `insert into public.exam_results` for a (student, subject) pair with no existing row **succeeded** (`is_current = true`, marks 99) and `report_card()` then counted it — overall **179/200 = 89.5 %**, subject position 1, rank affected; (b) `insert … marks 999` on a `max_marks 100` exam **succeeded**; (c) marks for a subject not taught in the student's class **succeeded**; (d) `update public.exams set status='approved'` then `'published'` **succeeded** with no `results.approve` permission (self-approval and self-publication of results); (e) the same clerk then rewound the published exam to `'draft'` and renamed/rescaled it (`name 'Edited After Publish'`, `max_marks 10`). The pre-existing guards (RPC `55006`, the `exam_results_current` unique index, `UPDATE` denial on `exam_results`) only stopped the narrowest case. Test written first: `tests/db/section1-cycle-r6.test.mjs` FAILED **6 of 8** against the pre-fix schema (`# pass 2 / # fail 6`), including a direct insert after publish and an approve/publish by direct UPDATE that "Missing expected rejection". |

Severity is Critical rather than High because the writer is an ordinary member role, the artefact is the report card and class rank that guardians receive, and the write is invisible to the audit chain (the RPCs write `exam.status_changed`; a direct UPDATE writes only the generic row trigger). No cross-tenant read or write was possible — the tenant boundary itself held.

### Fix — `db/migrations/20261203000041_examination_integrity_guards.sql`

Forward-only, following the `expenses_guard` / attendance-correction pattern already used in the schema: the domain rule moves from "only the RPC does this" to "the table cannot do otherwise".

- `exams_guard` (BEFORE UPDATE/DELETE): a client session may not change `status` at all — transitions belong to `set_exam_status()`, which also writes the audit row; may not move an exam to another school/year/author; may not modify a **published** exam; may not change the paper (name/kind/date/max_marks/term) once marks exist; may not delete a published exam.
- `exam_results_guard` (BEFORE INSERT): the exam must still be `draft`, the mark must be within `max_marks`, the subject must be taught in **every** class the student is currently enrolled in (a second enrolment can no longer be used to smuggle an off-timetable subject in), and a correction **supersedes** the previous current row instead of dying on the partial unique index.
- `exam_results_write_guard` (BEFORE UPDATE/DELETE): marks are insert-only history; only the supersede flag may move, and only downwards.
- Trust: the guards are SECURITY INVOKER so `current_user` is the real caller; a SECURITY DEFINER RPC, the schema owner and a cascade are trusted. The two privileged operations they need are isolated in narrow SECURITY DEFINER helpers (`_exam_guard_state`, `_exam_result_supersede`) that re-check `results.enter_marks` themselves, so calling a helper directly can never exceed what entering marks already allows. Trigger bodies are `REVOKE`d from `anon`/`authenticated`.
- The INSERT policy now states the draft-only rule too, so a direct insert is refused at the policy layer as well as by the trigger; `exams_select` gained `results.enter_marks` (nothing else — see the regression below) because the policy reads `exams` under the caller's own SELECT policy.

The RPCs themselves are untouched: `enter_exam_marks()` and `set_exam_status()` keep their validation, locking and audit rows, and the legitimate draft path still works (proved by "the legitimate clerk path still works end to end" and "the approve permission still drives the RPC transitions"). Draft exam deletion with its marks still cascades and still writes the `delete` audit row (verified on a probe: 1 exam + 1 mark removed, audit row present).

### A regression this cycle caused and caught

The first version of the fix replaced migration 74's `exams_select` with `… or public.is_teacher()`. `is_teacher()` is **tenant-wide** (it answers "is a teacher somewhere"), so a teacher of another school could read the exam: `tests/db/section1-tenant-boundaries.test.mjs` failed 3 tests (`1 !== 0` on a cross-school exam read) and `npm run test:db` went to 269/273. The policy was restored to migration 74's deliberately school-scoped `my_role_keys(school_id) && array['teacher','academic_officer','headmaster']` form, and `tests/db/section1-cycle-r6.test.mjs` now pins both halves ("a marks clerk can read the exams they are entering marks for"). This is recorded because the failure is evidence that the isolation tests actually bite.

### Dismissed in this cycle (probed, not findings)

- `attendance_sessions` / `attendance_records` direct inserts: probes that failed were **probe artefacts**, not holes. `insert … returning id` re-checks the SELECT policy on the new row, so a clerk who may `attendance.record` but not `attendance.view` sees `42501`; the same insert without `RETURNING` succeeds. Ownership column, tenant scope and the `attendance_sessions_unique` constraint all behave.
- Moving an attendance session to another school's class: `42501` (no UPDATE grant at all on `attendance_sessions`/`attendance_records`).
- `gwo:` provenance replay through `record_payment()`: refused with `22023` (R4 fix holds); `verify_payment` still enforces maker–checker and `finance.approve_refund`.
- Sweep of every `authenticated`-updatable table with a `status`/`state`/`is_current` column: `academic_years`, `terms`, `employees`, `announcements`, `support_tickets`, `student_scholarships`, `student_discount_eligibility`, `admissions`, `platform_subscription_invoices` all carry a status guard or a deliberately permission-gated state machine; `exams` was the only exception and is now closed.
- `role_permissions_guard` cannot be used to grant a permission the actor lacks; `membership_roles_guard` blocks self-escalation (R5 result, re-confirmed by the escalation sweep).

### Gates re-run after R6

| Gate | Result |
| --- | --- |
| `tests/db/section1-cycle-r6.test.mjs` | **9 / 9** pass after the fix (6 of them failed before it) |
| `npm run test:db` | **274 / 274** pass, 0 skipped (265 before this cycle) |
| `tests/db/section1-acceptance.test.mjs` | **20 / 20** pass |
| `npm run test:migrations` | PASS — 39 base + **46** upgrade, canonical contract, idempotent re-run |
| `npm run test:migrations:populated` | PASS — 2 scenarios, 13 row classes, 8 post-upgrade invariants |
| `npm run check:rls` / `npm run audit:rls` | PASS |
| `npm test` (unit) | **243 / 243** |
| `npm run typecheck` / `npm run lint` | clean |
| `npm run build` | PASS (production build, 48/48 static pages) |
| Catalog snapshot | refreshed — 6 new functions, 2 triggers, 2 policies |

The populated/adversarial upgrade run matters here: migration 85 adds triggers to `exams`/`exam_results`, and the existing fixtures (including `section1-tenant-boundaries` which writes exam rows as `postgres` and as owners) still produce the same 13 row classes, so the guards did not make legitimate data unwritable.

### What this cycle does not change

Section 1 is still **NOT CLOSED**. The Neon runtime row is still **NOT MET** (no Neon endpoint or runtime login exists in this environment; `npm run verify:neon-runtime` continues to fail closed on a non-Neon target and no attempt was made to pretend otherwise). The clean-cycle criterion is still unmet: R6 is a cycle that found a Critical defect, so there are still no two consecutive cycles free of new Critical/High/Medium findings — R7 would need to be clean. Browser E2E remains unverified (no Chromium, download hosts not allowlisted). The `assertStudentOperation` lead (a `parent`/`student` role passes the `linked` branch for `view`/`attendance`/`documents` and per-student scoping then rests entirely on RLS) was reviewed this cycle and found **not exploitable**: `exam_results_select`, `attendance_records_select` and the document policies all bind the row to `is_guardian_of` / `is_own_student` / published+current state, and the `/my-children` page and DAL queries are `user_id`-scoped; it stays on the list as defence-in-depth debt, not a finding.

## Audit cycle R7 — 2026-12-04 (outbound fan-out and the last-owner oracle)

PR #25 was merged (`706514f`) before this cycle started, so R7 audits the schema as it now stands on `master` (migration 041). As before, every probe ran in a rolled-back transaction against the local disposable PostgreSQL cluster; nothing was deployed and no provider was contacted.

This cycle deliberately attacked the two rows of the user's checklist that previous cycles had only covered from the *permission* side — **announcement authorization** and **guardian revocation** — by asking not "who may send?" but "who is the message actually delivered to?".

### New confirmed findings

| ID | Severity | Finding | Evidence |
| --- | --- | --- | --- |
| S1-021 | **High** | Guardian revocation was not honoured by the outbound fan-out. `set_student_guardian_active(p_student,p_guardian,false)` is the modelled revocation path (it flips `student_guardians.active`, writes `guardian_link.revoked`, and R5 already tests it), but two of the four fan-out functions built their recipient list straight from `student_guardians` without checking `active`: `notify_announcement()` kept sending every announcement to the revoked guardian, and `resend_reminder()` kept queueing child-specific fee SMS for them — precisely the "a revoked guardian gets no new child-specific messages" requirement. `run_reminder_generation()` (the scheduled worker) had the same gap. `send_message()` was the only one that filtered, which is why the defect never showed on that journey. | Reproduced: after revoking one of two guardian links, `notify_announcement()` still created a notification for the revoked account (2 notifications per call, one per guardian); `resend_reminder()` queued a `message_outbox` row addressed to the revoked guardian. Pre-fix test file FAIL 5 of 6. |
| S1-023 | **High** | The `audience` column was not honoured in the direction that matters. The staff branch addressed **every** active membership, and a guardian is an active membership holding the `parent` systematic role — so `audience='staff'` announcements were fanned out to guardians. | Reproduced with one owner (staff role) and one guardian: `audience='staff'` produced a notification for the **guardian** account (`YES`); `audience='guardians'` correctly skipped staff. Staff-directed content therefore reached guardians, up to the full 4000-character body. |
| S1-022 | Medium | `would_remove_last_owner(p_school,p_membership)` was a cross-tenant existence oracle. It is SECURITY DEFINER, STABLE and executable by `authenticated`, and answered for **any** school with no authorization: `true` meant "this membership id holds `school_owner` at that school", `false` meant "it does not". | Reproduced: an accountant of school B queried a membership id of school B and got `true`; the same call for a foreign membership resolved instead of refusing. Any signed-in user of any tenant could enumerate another tenant's owner membership ids. |

Also found in the same function and fixed with it: `notify_announcement()` was **not idempotent** — two calls for one published announcement created two notifications per recipient (12 rows for 3 recipients), and a recipient who is both a guardian and a staff member received the announcement **twice inside a single call** because both branches inserted.

### Fix — `db/migrations/20261203000042_revocation_aware_fanout_and_owner_oracle.sql`

- `notifications` gains `announcement_id` (FK to `announcements(school_id,id)`, cascade) plus a partial unique index `(school_id, user_id, announcement_id)`, so one announcement can produce at most one notification per recipient. Both insert branches use `not distinct from`-style idempotency and report `row_count`, so the return value is the number actually created.
- `notify_announcement()` addresses only guardians with at least one **active** link, and for staff audiences only memberships holding a role other than `parent`/`student`.
- `resend_reminder()` and `run_reminder_generation()` filter `sg.active`; `resend_reminder()` now raises `P0002` rather than returning `{"queued":0}` when every link is revoked, so the UI cannot report a reminder as sent when nothing was addressed.
- `would_remove_last_owner()` requires `members.manage` or platform administration for API callers. **The first attempt at this check did not work and is recorded here because the subtlety is easy to repeat:** inside a SECURITY DEFINER body `current_user` is the function *owner*, so `current_user in ('authenticated','anon')` is never true. The acting role must be read from the `role` GUC (`current_setting('role',true)`), which is `authenticated` under a PostgREST request and `none` for a trusted definer/owner call — verified empirically before use. All four in-repo callers (`set_membership_status`, `remove_school_member`, onboarding, the membership trigger) run as definers and keep working.

### A test-harness bug this cycle produced, not a product defect

Three assertions initially failed for the wrong reason and were corrected rather than "fixed" by weakening the test:

1. `send_message` appeared to disobey revocation until it turned out that a **failing assertion had aborted the test before its state-reset line**, leaving the fixture re-activated. The restore now sits in `finally`; a failure in one test can no longer masquerade as a failure in the next.
2. A revoked guardian kept receiving `audience='all'` notifications — correctly, because a guardian account is also an active school member and `all` includes staff. The tests now use `audience='guardians'` to isolate guardianship, and a separate test covers the staff direction.
3. The tenant-oracle assertion matched `/last owner/` but Postgres raises "You cannot change your own membership" first for the actor's own membership; the assertion was widened to accept the actual refusal.

Two real defects were also found by these failures: the `audience='staff'` leak (S1-023) and the initial broken `current_user` guard described above.

### Dismissed in this cycle (probed, not findings)

- SECURITY DEFINER sweep: 176 definer functions, 109 executable by `authenticated`, all with a fixed empty `search_path`; a body-level scan for sensitive-table access without an authorization helper returned only `would_remove_last_owner` (now S1-022). `platform_*` functions all call `platform_assert_admin()`.
- `anon` surface: no table or view grants at all; the 63 anon-executable functions are `pgcrypto`, trigger functions and pure helpers (`sibling_rank`, `count_siblings`, `_installment_rows`, `platform_period_end`), none of which read tenant rows.
- Overpayment through `record_payment()`: refused with `22023 Payment exceeds the outstanding balance by …`, so R4's money fixes still hold.
- Bypassing the R4 portal-consent fix by direct `UPDATE`: `guardians` and `students` have no `UPDATE` grant for `authenticated`, so consent cannot be rewritten.
- `is_teacher()` cannot be substituted into a school-scoped policy (R6's lesson, re-checked across all 156 policies).

### Gates re-run after R7

| Gate | Result |
| --- | --- |
| `tests/db/section1-cycle-r7.test.mjs` | **8 / 8** pass after the fix (5 of them failed before it) |
| `npm run test:db` | **282 / 282** pass (274 before this cycle) |
| `tests/db/section1-acceptance.test.mjs` | **20 / 20** |
| `npm run test:migrations` | PASS — 39 base + **47** upgrade, idempotent |
| `npm run test:migrations:populated` | PASS — 2 scenarios, 13 row classes, 8 invariants |
| `npm run check:rls` / `audit:rls` | PASS |
| `npm test` (unit) | **243 / 243** |
| `typecheck` / `lint` / `build` | clean / clean / PASS (48/48 pages) |

### What this cycle does not change

Section 1 is still **NOT CLOSED**. The Neon runtime row remains **NOT MET** (no Neon endpoint or runtime login exists here; `verify:neon-runtime` fails closed). The clean-cycle criterion is still unmet: R6 found a Critical defect and R7 found two High and one Medium, so the count of consecutive clean cycles is zero. Browser E2E remains unverified. The two defects R7 did *not* fix are recorded for the next cycle rather than claimed as clean: `notify_announcement()` has no per-call rate limit (an `announcements.manage` holder can still re-trigger fan-out for any published announcement, though now without producing duplicate rows), and `run_reminder_generation()`'s `quiet_from`/`quiet_until` quiet-hours columns are not consulted when queueing.

---

## Cycle R8 — 2026-12-03 — full Section 1 re-execution

Full report: `docs/audit-loop/SECTION-1-CYCLE-R8.md`. Two **High** defects found and fixed; Section 1
still **NOT CLOSED** (consecutive clean cycles = 0).

- **S1-024 (High).** The staff invite code lived on `public.schools`, guarded only by
  `schools_select_member` / `using (is_school_member(id))`. RLS is row-level, so a **permission-free
  parent** could read the code — the only credential of `request_staff_registration()` — and there was
  no rotation path anywhere (`grep` for rotate found only `pg_rotate_logfile`). Reproduced:
  `select invite_code from public.schools where id=<own school>` → `71D0670BDB0D`.
- **S1-025 (High).** `request_staff_registration()` let the applicant choose `headmaster`/`school_admin`.
  Reproduced end to end: outsider + code → pending `headmaster` request → owner approves → active
  membership with 23 permissions (`members.manage`, `staff.manage`, `finance.approve_refund`,
  `results.approve`, `students.archive`, …).
- **Fix:** migration `20261203000043_staff_invite_capability_scope.sql`. Capability moved to
  `public.school_staff_invite_codes` (RLS forced, **zero** grants) served by
  `my_school_invite_code()` (`settings.manage`) and `rotate_school_invite_code()` (audited); an
  `AFTER INSERT` trigger on `schools` mints a code on every creation path; the column is dropped from
  `schools`; `request_staff_registration()` refuses administrative roles with `42501`.
  Settings page reads through the helper and gained a Rotate dialog.
- **Rejected first attempt (honest):** column-level `SELECT` grants on `schools` passed every
  functional test but `npm run audit:rls` correctly failed it (the gate requires table-level `SELECT`
  for tables the app reads: `src/dal/admin.ts:12`, `finance.ts:167`, `platform-unmatched.ts:5`,
  `support.ts:69`). The gate was not weakened; the design changed instead.
- **Also re-verified this cycle:** 102 definer functions attacked cross-tenant (0 escapes); subscription
  and usage RPCs deny cross-tenant calls and deny self-service plan changes; capability tokens are
  122-bit UUIDs behind `/^[0-9a-f]{32}$/`; `handle_new_user()` trusts no user metadata and platform
  authority comes only from `platform_admins`; no worker role can execute any of the 21
  platform-touching functions.
- **Gates:** `test:db` **291/291**, r8 suite **9/9**, `test:auth` 13/13, `test:storage` 9/9,
  migrations 39 + **48**, populated 2/13/8, `check:rls`/`audit:rls` PASS, unit 243/243,
  typecheck/lint/build clean (48/48 pages).

---

## Cycle R9 — 2026-12-03 — full Section 1 re-execution

Full report: `docs/audit-loop/SECTION-1-CYCLE-R9.md`. One **High** defect found and fixed; Section 1
still **NOT CLOSED** (consecutive clean cycles = 0). Baseline `fee1d98` (PR #27 merged), database
recreated and migrated from empty (88 migrations).

- **S1-026 (High).** `guardians_select` granted a **revoked** guardian continued read of their own
  record. The self-service branch was
  `((user_id = auth.uid()) and is_school_member(school_id))` — it trusted `guardians.user_id` and never
  consulted `student_guardians.active`. Revocation only flips `sg.active` (deliberately keeping
  `user_id` for re-linking), and **`guardians_select` was the only guardian-derived predicate in the
  schema that did not check `active`** — `is_guardian_of`, `my_guardian_student_ids`,
  `can_view_student_finance` and the `student_guardians` / `students` / `message_outbox` /
  `notifications` policies all do. Reproduced as a `parent` with an empty permission set:
  `select full_name, phone, address from public.guardians where id=<own>` returned
  `{"full_name":"Revoked Parent","phone":"+255700111222","address":"12 Secret Lane"}` before **and
  after** `set_student_guardian_active(<child>,<guardian>,false)`, while `is_guardian_of` correctly
  returned false. Same class as R7's S1-021; this is the remaining reader.
  **Fix:** migration `20261203000044` — the self-service branch now requires an active link to a
  student in the same school; staff branches unchanged, so re-linking still works.
- **Scope measured, not assumed:** the revoked parent saw no child, finance, attendance, result,
  message or document rows and no other family's guardian. Graded High for that reason.
- **New dimension attacked this cycle — cross-tenant WRITES.** Read isolation had been tested before;
  writes had not. School A's owner against School B's `payment_gateways` (API secret),
  `student_guardians`, `membership_roles`, `role_permissions`, `class_subjects`: **0 rows written**,
  B's gateway key intact, B's guardian link intact.
- **Also verified independently:** 179 definers all owned by `postgres`; 111 authenticated-executable
  definers resolved through the call graph, only 2 without any reachable guard (`is_system_role`, a
  classifier; and the token-gated `settle_verified_*` pair, whose tokens tenants cannot mint). FORCE RLS
  is off on 73/79 tenant tables — documented as **not load-bearing** under a superuser definer owner
  rather than claimed as coverage. Workers hold **zero** tenant-table grants and their definers take no
  tenant parameter. `message_outbox.claim_token` is readable by the addressed guardian but the consuming
  RPC is `sms_service`-only (`42501`), so defence-in-depth only.
- **Gates:** `test:db` **296/296**, r9 suite **5/5**, auth 13/13, storage 9/9, migrations 39 + **49**,
  populated 2/13/8, `check:rls`/`audit:rls` PASS, unit 243/243, typecheck/lint/build clean (48/48).

---

## Cycle R10 — 2026-12-03 — full Section 1 re-execution

Full report: `docs/audit-loop/SECTION-1-CYCLE-R10.md`. **No new Critical/High/Medium.** First cycle in the
audit to end without one. Section 1 is still **NOT CLOSED**: the exit condition is two consecutive clean
cycles and this is one. Baseline `29bcfcf` (PR #28 merged); database recreated and migrated from empty.

- **Added value without a vulnerability to fix — structural tests.** `tests/db/section1-cycle-r10-structural.test.mjs`
  (6 tests) makes permanent two properties that were previously hand-verified once per audit:
  every `SECURITY DEFINER` pins `search_path` / is not reachable by `anon` / carries no PUBLIC grant, and
  every view is `security_invoker`. Plus: no worker role holds a grant on a `school_id` table, and
  `authenticated` is a member of no other role. Proven to bite by injecting an unpinned definer, an
  owner-mode view and a default-ACL definer (each flipped 0 → 1 → 0 after rollback).
- **Two of my own assertions were wrong and were corrected, not loosened:** `proacl::text LIKE '%=X/%'`
  matched the healthy owner grant `{postgres=X/postgres}` (181 false positives) — replaced with the
  accurate pair `proacl IS NULL` / explicit `{=X/`; and a missing `FROM` alias.
- **New dimensions attacked (all clean):** un-revocation by the parent itself (5 vectors, all blocked);
  quota bypass via direct table write (`students_plan_limit` → `guard_student_limit` → `_adjust_capacity`
  enforces at the table, not just in `assert_student_limit`); `system_settings` is SELECT-only and holds
  three non-secret flags; object-key forging via `safeFileName` (the server UUID precedes the name, so the
  `uploads/<schoolId>/` prefix cannot be moved); asymmetric dual-role (owner of A, teacher of B) in both
  directions; 45 id-taking RPCs all bind or re-derive `school_id`; `anon` cannot execute any definer;
  all four `platform_*owner_activation*` RPCs gate on `platform_assert_admin()`; money RPCs
  (`reverse_payment`, `adjust_invoice`) check `finance.approve_refund`/`finance.manage_fees` with waivers
  additionally requiring approval, and the money tables are SELECT-only to `authenticated`.
- **Per-command policy coverage** now enumerated for every (table, granted command) pair: **0 gaps**.
- **One hypothesis tested and disproved:** definer hijack via a shadowing `search_path` — all 179 definers
  pin it and policy expressions are stored pre-parsed. Recorded so it is not re-tested.
- **Gates:** `test:db` **302/302**, r10 structural **6/6**, auth 13/13, storage 9/9, migrations 39 + 49,
  populated 2/13/8, `check:rls`/`audit:rls` PASS, unit 243/243, typecheck/lint/build clean (48/48).

---

## Cycle R11 — 2026-12-03 — full Section 1 re-execution, second clean cycle

Full report: `docs/audit-loop/SECTION-1-CYCLE-R11.md`. Baseline `d8b819a` (PR #30 merged, tree identical to
the branch). Database recreated, 88 migrations from empty.

**No new Critical/High/Medium.** R10 and R11 are both clean: **the two-consecutive-clean-cycle criterion is
met**. Section 1 is nevertheless **NOT CLOSED** — two requested evidence rows are unmet and one has regressed:
no committed evidence of a verified Neon run (`verify:neon-runtime` is never invoked in CI and the repo still
declares it NOT MET), and Vercel deployment fails on `master` `d8b819a`. **Superseded by R12:** the failure is intermittent, not
production-only — `3a6caff` failed as a *branch preview*, and success/failure alternate across byte-identical
trees (`60bc6a8` ok vs `d8b819a` fail, `git diff --stat` empty; `6724f7e` ok vs `3a6caff` fail). The earlier
"production-only, probably the Hobby 2-cron limit" explanation is **withdrawn**. Cron paths, `next.config.ts`,
`vercel.json` and lockfile drift were all ruled out locally; the pattern fits an intermittent plan/quota or
build-resource limit. Both failing deployment logs are needed from someone who can reach vercel.com. Also recorded: the `Reconcile platform
payments` workflow has failed on every run since R10, with logs unretrievable — **unverified, not passed**.

- **"Migrations 66" resolved**: the 66th and 67th in order are exactly `20261203000022_..._revocation.sql` and
  `20261203000023_..._usage_integrity.sql`. Both verified to *function*: all three fan-out definers filter
  active guardians, `is_guardian_of` still carries `and sg.active` (S1-026), and the three `assert_*`
  reservation primitives are not executable by `authenticated` while enforcement sits on table triggers.
- **New attack class added — trust-anchor substitution.** Every policy and definer authorizes against
  `auth.uid()`, so R11 tested whether it can be redefined. 8 vectors (CREATE on `auth`/`public`, REPLACE
  `has_permission`/`is_guardian_of`, ALTER/DROP `auth.uid`, INSERT/SELECT/UPDATE `auth.users`) all `42501`;
  `authenticated` holds CREATE on neither schema and `auth.users` is ungranted despite RLS being off.
- **R9 open question formally closed.** 11 escalation vectors, all blocked; `UPDATE schools.name` and
  `DELETE membership_roles` executed but wrote **0 rows** (RLS-filtered), final state `roles=[teacher] perms=1`,
  school name and owner status unchanged. Asserting end state, not just the error code, is the point.
- **Inventory correction:** `schools` is tenant-scoped (FORCE RLS on) and `storage_cleanup_cursors` is
  worker-internal with zero grants — so **80** tenant tables, **7** with FORCE RLS, not the 79/6 carried since R10.
- **Tests:** `tests/db/section1-cycle-r11-adversarial.test.mjs`, 18 tests; `test:db` **320/320**. Proven to bite:
  granting CREATE on `auth` or `public` flips the measured state the tests assert on. Honestly noted: the
  `ALTER FUNCTION auth.uid()` probe is guarded by ownership, not by the JWT-body assertion.
- **Gates:** 12/12 green, runtime contract 5/5, `runtime:preflight` ok, migrations 39+49, populated 2/13/8,
  `check:rls`/`audit:rls` PASS, unit 243/243, typecheck/lint/build clean.

---

## Cycle R12 — 2026-12-03 — worker least-privilege lockdown (operator-supplied SQL reviewed)

Full report: `docs/audit-loop/SECTION-1-CYCLE-R12-WORKER-LOCKDOWN.md`. An operator supplied a "Master Lockdown"
block for the Neon SQL editor (worker NOINHERIT; REVOKE ALL ON ALL TABLES from workers and PUBLIC in public/auth;
ALTER DEFAULT PRIVILEGES). Measured verbatim in one rolled-back transaction: **its entire net effect was dropping
`maintenance_service`'s four grants on `storage_cleanup_cursors`.** NOINHERIT was already true (0 inheriting),
tables carried 0 PUBLIC entries, and a new table already grants nothing — so the ALTER DEFAULT PRIVILEGES half
recorded nothing.

Adopted, because the revoke is a genuine improvement: the grant at
`20261202000007_storage_reservations_and_lifecycle.sql:126` has **no in-code call site**, and
`src/app/api/cron/r2-cleanup/route.ts` reaches the cursor only through SECURITY DEFINER functions. Verified
before/after: direct select flips to `42501`, all definer calls and the worker lease still succeed — so the R2
cleanup cron is unaffected and worker access now flows only through audited definers.

Shipped as `db/migrations/20261203000045_worker_least_privilege_lockdown.sql` (89 migrations), idempotent and
re-asserted on every migrate, which also closes three holes the block missed: **sequences** (REVOKE ON TABLES
does not touch them), **functions defaulting to PUBLIC EXECUTE** (63 were `proacl IS NULL`; all SECURITY INVOKER,
so not an escalation path, but a future one would be), and **schema CREATE** for the worker roles. The migration
fails with `42501` if any invariant regresses, and explicitly asserts the two cursor functions the 04:00 cron
needs.

- **A fragility I hit and removed:** my first version hand-listed GRANT statements and broke on drift
  (`record_storage_cleanup_run(text,...)` — the real signature is `(bigint, boolean, ...)`). Replaced with a
  catalogue snapshot-then-restore, which cannot disagree with reality and also protects the `proacl IS NULL`
  functions (`gen_random_uuid`, `count_siblings`, trigger helpers) from losing `authenticated` access.
- **Measurement trap recorded:** my first probe reported "189 PUBLIC table grants" — it queried
  `information_schema.role_table_grants` for `grantee='PUBLIC'` without filtering `table_schema`, so it counted
  `pg_catalog` (127) and `information_schema` (62). Authoritative `pg_class.relacl ~ '\{='` over public/auth: **0**.
- **Tests:** `tests/db/section1-cycle-r12-worker-lockdown.test.mjs`, 14 tests. `test:db` **334/334** (was 320);
  migrations 39 + **50**.
- **Recommendation:** run `npm run migrate`, not the SQL-editor block — the block is untracked drift that will not
  survive a branch rebuild and misses sequences, functions and schema CREATE.

---

## Cycle R15 — 2026-12-12: the four suspected risks re-tested against installed definitions

Baseline for this cycle: `origin/master` `0969abd` (0969abdb45c75a2e56a4ae48896325fd66af1b06). Working
branch `arena/d5b46d4e-new-school-management-saas-dev`. Environment: **local disposable PostgreSQL
16.16** (`127.0.0.1:55432`, synthetic data only), reusing the cluster established in R1. No Neon, no
R2, no provider call, no Production access. The local database carries the full migration ledger, so
"installed definition" below means *after every migration*, not the migration source text.

Revision to an earlier note: `S1-001`–`S1-004` were recorded when the baseline was `bc1dddc`. Two of
the four fixes landed **after** that baseline (`20261203000042` on 2026-12-04, `20261203000104` on
2026-12-06), so "still suspected" was correct *for `bc1dddc`* and is stale for `0969abd`.

### Disposition of the four suspected risks — measured, not read from source

| ID | Severity | Disposition | Direct evidence |
|---|---|---|---|
| S1-001 cross-school exam-header visibility | CRITICAL | **DISPROVED** | Installed `exams_select` USING is `(has_permission(school_id,'results.view') OR has_permission(school_id,'results.enter_marks') …)` — scoped to the **row's** school. The global `is_teacher()` OR-branch described in the finding is not installed. Replaced by `20261203000024_tenant_rpc_and_exam_isolation.sql` (2026-12-03). Covered by `tests/db/section1-tenant-boundaries.test.mjs` — PASS 21/21. |
| S1-002 unauthorized announcement fan-out | HIGH | **DISPROVED** | Installed `notify_announcement` (`prosecdef=true`, owner `postgres`, ACL `authenticated=X`) contains `has_permission(p_school,'announcements.manage')` before any fan-out. Later migration `20261203000042_revocation_aware_fanout_and_owner_oracle.sql` (2026-12-04) is revocation-aware. Covered by `tests/db/section5-cycle3-cross-tenant-rpc-matrix.test.mjs` — PASS 4/4 (cross-tenant admin reaches no function; School A byte-for-byte unchanged). |
| S1-003 cross-school subscription-status read/mutation | HIGH | **DISPROVED** | Installed `check_school_subscription` contains `is_platform_admin()` and is no longer conditionally created ambiguously (`20261203000038_subscription_state_read_only.sql`). Same PASS 4/4 matrix asserts no cross-tenant reach and no mutation. |
| S1-004 SMS dispatch after guardian revocation | HIGH | **DISPROVED** | `claim_sms_outbox` **and** `begin_sms_delivery` both re-check `student_guardians.active`, so revocation before *claim* is closed, not only before *attempt*. Covered by `tests/db/sms-dispatch-revocation-app.test.mjs` (dispatcher suppresses revoked delivery before claim **and** after claim) — PASS 1/1; `tests/db/sms-revocation-dispatch-order.test.mjs` — PASS 1/1; `tests/db/section1-cycle-r12-worker-lockdown.test.mjs` — PASS 14/14. |

### Important limit on the S1-004 disposition

The database boundary is proven. **The residual risk is inherent, not a defect:** a message already
accepted by the provider cannot be recalled. The system guarantees "no dispatch if revocation wins
before the claim/begin boundary, and no duplicate or continued delivery after it" — it cannot
guarantee "no delivery if revocation races a provider call already in flight". This must be stated
to the owner as an operational boundary, not treated as code to be fixed.

### Commands and outcomes (this cycle)

| Command | Result |
|---|---|
| `node -e` catalog query: `pg_get_functiondef`, `prosecdef`, owner, `proacl` for `notify_announcement`, `check_school_subscription` | PASS — both present, both carry a caller check |
| catalog query: `pg_policy` for `exams` / `exam_results` | PASS — `exams_select` row-scoped; `exam_results_select` via `may_read_exam_result` |
| `npx tsx --test tests/db/section5-cycle3-cross-tenant-rpc-matrix.test.mjs` | PASS 4/4 |
| `npx tsx --test tests/db/section1-tenant-boundaries.test.mjs` | PASS 21/21 |
| `npx tsx --test tests/db/sms-dispatch.test.mjs` | PASS 6/6 |
| `npx tsx --test tests/db/sms-dispatch-revocation-app.test.mjs` | PASS 1/1 |
| `npx tsx --test tests/db/sms-revocation-dispatch-order.test.mjs` | PASS 1/1 |
| `npx tsx --test tests/db/section1-cycle-r12-worker-lockdown.test.mjs` | PASS 14/14 |

### Verdict for this cycle

**The four named Section 1 risks are closed.** Section 1 is **still NOT CLOSED** as a whole, because
the guide's other mandatory criteria remain unmet and are unaffected by this cycle:

- **Non-production Neon role/ACL verification — BLOCKED.** No Neon project was provisioned by the
  owner. Local PostgreSQL 16 evidence is not a substitute; membership `SET`/`INHERIT`/`ADMIN`
  options and ACLs on Neon must be read there.
- **Browser E2E for current changes — NOT VERIFIED locally** (no Chromium in this sandbox; outbound
  allowlist excludes the browser download hosts). Hosted CI covers the committed tree only.
- **Two consecutive clean adversarial re-audit cycles — not yet met.** This is cycle R15; R14 is the
  prior. A second clean cycle after this one is still required.
- **Full action × route × DAL matrix and populated-upgrade verification** from earlier cycles remain
  outstanding.

### Resume instructions

- Next action: run one further adversarial cycle (R16) against the same disposable cluster, focused
  on the operations the guide lists that no existing suite names: multi-school user reusing an
  old-school ID, staff membership removed mid-session, cache reuse across schools, and forged
  foreign IDs to every export route.
- Exact command: `npx tsx --test tests/db/section1-*.test.mjs` after adding the new cases.
- Required environment: local PostgreSQL 16 with the migration ledger applied; `DATABASE_URL`,
  `RUNTIME_DATABASE_URL` (`shuledesk_app_test`), `AUTH_DATABASE_URL` (synthetic only).
- Blocking for closure: owner-provisioned non-production Neon project, and a browser run.

---

## Cycle R16 — 2026-12-12: the multi-school case (the gap no suite covered)

Same disposable cluster as R15. New suite: `tests/db/section1-cycle-r16-multi-school.test.mjs`, 7 cases.

### Why this was a real gap

Every existing cross-tenant suite uses a user who belongs to **one** school. They prove "an outsider
is refused". None proved "a legitimate member of *both* schools is still confined to the school whose
permission is being evaluated". The failure mode differs and is far quieter: an outsider attack
returns an error, while a multi-school leak returns **200 with the wrong school's rows** — success
that looks like success. A school group with a headmaster or accountant in two schools is the first
real customer to hit it.

### Results

| Case | Assertion | Result |
|---|---|---|
| R16-1 | Fixture integrity: one person holds two **active** memberships | PASS |
| R16-2 | A member of both sees both schools' exam headers, and **nothing** from a third school | PASS |
| R16-3 | A membership id from A cannot be paired with B's school id | PASS |
| R16-4 | A role held in A confers nothing in B (**no role union across schools**), and closing B leaves A intact | PASS |
| R16-5 | Control: a non-member sees neither school | PASS |
| R16-6 | Suspending one membership closes one school and leaves the other working | PASS |
| R16-7 | Combined with S1-002: a teacher in A cannot trigger B's announcement fan-out | PASS |

### Sabotage proof (this suite is not vacuous)

`has_permission(p_school, p_key)` was replaced with "is the caller an active member of **any** school",
which is precisely the role-union bug. Result: **4 of 7 cases failed** —

```
not ok R16-2  a member of both schools reads each school's exams, and only that school's
not ok R16-4  a role held in A does not confer its powers in B
not ok R16-6  suspending one membership does not disturb the other
not ok R16-7  a published announcement in B does not fan out for a caller acting in A
```

The original definition was then restored from `pg_get_functiondef` captured **before** the sabotage,
verified to carry `p_school` scoping again, and the suite plus both neighbouring cross-tenant suites
re-ran clean (7/7, 21/21, 4/4). The sabotage was applied to a disposable database only.

### Two fixture bugs found and fixed in the harness (recorded so they are not repeated)

- `school_memberships` is unique on `(school_id, user_id)`. A second `grant()` for a new role
  **reuses** the existing membership; inserting another one fails and the failure reads like a
  product defect.
- `platform_create_school(p_owner, …)` requires a real owner account — the platform admin's own id
  raises "The owner account does not exist".

### Verdict

Section 1 remains **NOT CLOSED**. Multi-school isolation is now directly proven and sabotage-proven,
but the closure blockers from R15 are unchanged: non-production **Neon role/ACL verification**
BLOCKED (owner must provision an empty Neon project), browser E2E NOT VERIFIED locally, full
action × route × DAL matrix outstanding, and this is the first clean cycle — a second consecutive
clean adversarial cycle is still required by the guide.

---

## Finding S1-005 — MEDIUM (test integrity, not product): a fixture that rots into a false failure

**Symptom.** `npm run test:db` reported 3 failures on today's date, all under
`S2-019 invoice attribution`. The first error was `term must fall within its academic year`.

**Root cause.** `tests/db/section2-invoice-attribution.test.mjs` pinned the academic year to
`2026-01-01`..`2026-12-31` but created the term with a *relative* window,
`current_date - 5`..`current_date + 20`. On 2026-12-12 that term ends **2027-01-01**, which is
outside the year. The product's own terms guard (`20261203000013_academic_workflow_invariants.sql:18`)
correctly raised `23514`. The remaining two failures were the same aborted transaction cascading.

**This is not a product defect.** The guard behaved exactly as designed; the fixture drifted. It is
recorded here because a rotted fixture is indistinguishable from a regression in CI output, and the
temptation is to weaken the product assertion to make it pass.

**Fix (test-only, no product or schema change).** The academic year is now relative —
`current_date ± 1 year` — and the test asserts its own precondition that the term falls inside the
year, so a future drift fails with a message naming the fixture instead of the product.

**Sweep for the same pattern.** Of 26 suites that mention `academic_years`, only two insert a `terms`
row with relative dates. `section2-period-close-surfaces.test.mjs` uses absolute 2030–2032 windows
and passes; it is not affected. No other suite is exposed.

**Regression result.** `npm run test:db` **961 / 961 pass, 0 fail** (was 958/961). `npm test`
**570 pass / 1 pre-existing skip**, typecheck and lint clean.

---

## Correction to the `vercel-production` CI gate (self-inflicted in PR #76)

The gate added in PR #76 failed on `0969abd` with the message *"Production is not being built from
this commit… whatever the domain is serving was built from an older revision"*. The owner reports
Production now serves `0969abd`, deployed with `npx vercel --prod`. **A CLI deployment registers no
GitHub check-run**, so the gate's premise — "no check-run ⇒ not built" — is wrong, and its message
asserted a conclusion its evidence does not support. That is the same error class the audit is
supposed to catch.

The gate still fails (deliberately — it cannot verify a CLI deploy), but the message now states the
two cases it cannot distinguish and says how to tell them apart honestly: read
`/api/health/variables` and compare `build.commitShort` with the commit. It no longer claims the
deployment is stale.

---

## Cycle R16 — 2026-12-12: second independent cycle

Baseline `0969abd`, branch `arena/d5b46d4e-new-school-management-saas-dev`. Cycle scope: hunt for NEW
tenant-isolation defects rather than re-run R15, plus the matrix work and browser evidence the guide
requires. Disposable PostgreSQL 16 only; no Production data, no provider calls, no deployment.

### Findings

| ID | Severity | Class | Disposition |
|---|---|---|---|
| **S1-006** | HIGH | Diagnostic, not tenant | `/api/health` has ALWAYS returned configuration detail at `checks.runtime_configuration`, never at the top level. Reading `response.missing` therefore always yielded `undefined` — which reads exactly like "this build lacks the field" and is what sent the deployment investigation after a cause that never existed. **FIXED**: the two NAME lists are mirrored to the top level; the nested contract is unchanged. |
| S1-007 | LOW | Residual, accepted | `_money_period_lock` / `_money_periods_lock` take transaction-scoped advisory locks keyed on school+month and reach no permission check. A caller holding a school id could hold that school's lock for the life of its transaction and delay its finance writes. Reachable only from server-side code (an end user cannot name an RPC); bounded by the transaction. **Tested, not dismissed**: R16-11/12/13. |
| S1-008 | MEDIUM | Test integrity | The e2e fixture built its cross-tenant school with a raw INSERT, so that school had **no role catalogue**; the multi-school person was silently role-less there. A test built on it could not distinguish "the boundary works" from "the fixture is broken". **FIXED** at the fixture, then verified by measuring the permission as the user. |

### S1-006 — evidence

Measured against the production build (`next build` + `next start`), three states:

```
all variables set   top-level keys: status, checks, timestamp
                    checks.runtime_configuration {"status":"ok"}
APP_URL absent      top-level keys: status, missing, checks, timestamp
                    body.missing ["APP_URL"]
                    checks.runtime_configuration {"status":"error",
                      "code":"required_configuration_missing","missing":["APP_URL"]}
APP_URL blank       body.missing []   body.blank ["APP_URL"]
                    checks.runtime_configuration {…"missing":[],"blank":["APP_URL"]}
```

Pinned by `tests/auth/health-runtime-shape.test.mjs` (5 cases), including one that plants a marker
value in three variables and asserts it never appears in the body. **No test previously pinned this
shape at all**, which is how the confusion survived several cycles.

### S1-008 — how it was found, and the honest cost

Three hosted browser runs failed before the boundary was exercised once:

1. run 1 — /forbidden not reached; ambiguous: either the switch failed or the session was stale.
2. run 2 — same, after a correct-by-measurement fixture; the ambiguity was intolerable, so the
   switch helper was made to assert the school it had switched to.
3. run 3 — failed AT the switch: the dropdown interaction never navigated. At this point the widget
   had consumed three CI cycles and the security property still had no evidence.

Resolution: stop driving the widget. `school_hint` is an httpOnly **cookie**, so forging it is both
the real attack and a stable test. run 4 — **PASS**, 33 browser tests green.

Root cause of runs 1–2 verified in the fixture, not guessed: `create_default_roles` is what gives a
school its roles. A raw-INSERT school has none, so `insert … select from public.roles` matched
nothing and the membership carried zero permissions. Measured after the fix, evaluated as the user:

```
Browser Acceptance School     roles=school_admin  members.manage = true
Cross Tenant Browser School   roles=teacher       members.manage = false
```

### Commands and outcomes

| Command | Result |
|---|---|
| `node scripts/audit-rpc-scope.mjs` | PASS — 145 callable SECURITY DEFINER functions; 137 reach a check (delegation followed to depth 4); 8 open with a written reason; **0 unexplained** |
| `npx tsx --test tests/db/section1-cycle-r16-multi-school.test.mjs` | PASS 7/7 (plus sabotage: 4/7 fail when `has_permission` ignores `p_school`) |
| `npx tsx --test tests/db/section1-r16-rpc-scope-guard.test.mjs` | PASS 3/3 |
| `npx tsx --test tests/db/section1-r16-money-lock-scope.test.mjs` | PASS 3/3 |
| `npx tsx --test tests/auth/health-runtime-shape.test.mjs` | PASS 5/5 |
| `npm run test:db` | PASS **967 / 967** |
| `npm run test:auth` | PASS **41 / 41** |
| `npm test` | 570 pass, 1 pre-existing skip, 0 fail |
| `npm run check:rls` / `npm run audit:rls` | PASS — restricted role, tenant visibility, write-policy coverage verified; no table operation depends on bypassing RLS |
| Playwright local | **BLOCKED** — no browser binary; `npx playwright install chromium` fails (host not allowed) |
| Hosted CI run 48960625778 | PASS — all six required checks; **Production browser acceptance 33/33** |

### Structural sweeps (no new defects)

- 83 tables carry `school_id`: **0 have RLS disabled**. 5 have RLS with zero policies (deny-all).
- 157 policies: 7 name no school-scoping construct. All 7 are legitimate and were read, not assumed —
  4 are global reference data (`permissions`, `retention_policy`, `subscription_plans`,
  `system_settings`), `profiles` uses `can_view_profile()` (properly school-scoped), and the two
  `unmatched_*` policies are transitive through `unmatched_payments`.
- Raw-pool use outside the DAL: `worker-db.ts` (explicit role allowlist), `cron/platform-admin.ts`
  (is_platform_admin + maintenance_service), `webhook.ts` and `platform-settlement.ts`
  (settlement_service), `job-run.ts` (invokes `service_role`-only RPCs; the runtime login is not a
  member of `service_role`, so end users cannot reach them).
- `cron/heartbeat` is deliberately unauthenticated: `last_status` comes from a column with
  `check (status in ('running','completed','failed'))`, so no error text can reach it.
- `public_gateway_order` is token-addressed (`^[0-9a-f]{32}$`, 128-bit) and returns only that order.
- `downloadUrl` re-checks school + permission + guardian/student relationship at signing time.

### Verdict

**Section 1 remains NOT CLOSED.** This is the first clean cycle after fixes, so the guide's
"two consecutive" condition is not met yet. Unchanged blockers:

- **Neon role/ACL verification — BLOCKED.** Vercel token reports `limited: true`; project list and
  env-var scopes are denied. Owner must provision an empty non-production Neon project.
- **Full action × route × DAL matrix — PARTIAL.** 21 routes, 29 action modules, 84 DAL functions
  were swept structurally and the high-risk paths read individually; there is no per-function
  executed matrix.
- **Production health response — BLOCKED** (cannot be fetched from this sandbox; owner must open it).

### Resume instructions

- Next: cycle R17 as the second clean cycle — re-derive the RPC scope audit and the multi-school
  sabotage, then attack the action × DAL matrix with executable cases per role.
- Command: `npm run test:db && npm run test:auth && node scripts/audit-rpc-scope.mjs`.
- Closure still needs: Neon project, the health response read by the owner, and a second clean cycle.

---

## Cycle R17 — 2026-12-12: second consecutive clean cycle

Baseline `0969abd`. Disposable PostgreSQL 16. Purpose: an **exhaustive** boundary check rather than
more spot checks, and a re-derivation of R15/R16's conclusions.

### New: exhaustive per-table sweep (`tests/db/section1-r17-no-membership-reads-nothing.test.mjs`)

The guide's matrix is normally written route by route, which covers the routes someone remembered.
This asks the same question of the database, for **every** table at once: a user who belongs to no
school must read zero rows. A new table carrying `school_id` is covered the moment it exists.

| Case | Result |
|---|---|
| R17-1 the sweep covers every school-scoped table (83 found; asserts ≥70 so it cannot pass vacuously) | PASS |
| R17-2 a user with no membership reads **zero rows from all 83 tables** | PASS |
| R17-3 the same user cannot insert into `students`, `invoices`, `payments`, `announcements`, `uploaded_files`, `profiles` | PASS |

**Sabotage proof.** A policy granting `authenticated` unconditional SELECT on `students` was added.
The sweep failed and named the table exactly:

```
not ok R17-2  these tables exposed rows to a user in no school:
      students: returned 1 row(s)
```

Policy removed, sweep re-ran 3/3 green.

### Matrix coverage statement (honest scope)

| Surface | Coverage | Status |
|---|---|---|
| 21 API routes | each read individually; every guard identified by the helper actually used (`requireSchool`, `getCtx`+`can`, `authorizeCron`, token, or platform gate). Two unguarded-by-design routes justified in R16 (`cron/heartbeat`, `health`). | **COVERED** |
| 145 callable SECURITY DEFINER functions | mechanically classified with delegation followed to depth 4; 0 unexplained; pinned by a test that fails on a new unguarded function | **COVERED** |
| 83 school-scoped tables | exhaustive read/write sweep as a user in no school, sabotage-proven | **COVERED** |
| 84 DAL functions across 22 files | the money, file, student, platform and attendance paths were read; **no per-function executed matrix exists** | **GAP — documented, not claimed** |
| 29 Server Action modules | structurally swept for caller-supplied ids; the high-risk paths read | **PARTIAL — no per-action executed matrix** |

The two partial rows are the remaining matrix gap. They are **not** claimed as verified.

### Re-derived conclusions (unchanged)

- RPC scope: 145 callable, 137 reach a check, 8 open with reasons, **0 unexplained** — same as R16.
- `check:rls`: PASS (restricted role, tenant visibility, write-policy coverage).
- The four original findings and the multi-school scenario: no new defect.

### Suite results

`test:db` **970 / 970** · `npm test` 570 pass / 1 pre-existing skip · `check:rls` PASS ·
hosted browser acceptance 33/33 (previous run, unchanged tree).

### Verdict against the guide's closure checklist

| Requirement | State |
|---|---|
| Four original findings have documented evidence | **MET** (R15, all four DISPROVED with direct tests) |
| Multi-school authorization tests pass | **MET** (7 DB cases + 2 browser cases, both sabotage/CI proven) |
| Full action × route × DAL matrix covered **or every gap documented** | **MET BY DOCUMENTATION** — two partial rows above are stated, not claimed |
| Neon runtime-role and ACL checks verified | **BLOCKED** — no non-production Neon project; Vercel token is `limited: true` so project/env scopes are denied |
| Required browser E2E evidence | **MET** — hosted CI, 33/33 |
| Full relevant test suite passes | **MET** — 970 DB, 570 unit, 41 auth, 33 browser |
| Two consecutive clean audit cycles | **MET** — R16 and R17 produced no new Critical/High/Medium *tenant-isolation* finding |
| No unresolved Critical/High/Medium tenant-isolation issue | **MET** — none open |

**Verdict: Section 1 remains NOT CLOSED**, solely because **one mandatory check is BLOCKED**. Per the
guide, a blocked mandatory test is not a PASS, and closure may not be claimed while one is outstanding.

### Exactly what unblocks closure

The owner must provision an **empty, non-production Neon project** (separate from Production, no
customer data) and, from a checkout, run the read-only verification there. Nothing else is missing:

1. `npm run migrate` against the new project (own isolated roles).
2. `npm run db:fingerprint` — record the fingerprint.
3. `node scripts/audit-rpc-scope.mjs` — expect 0 unexplained.
4. `npm run check:rls` — expect PASS.
5. Read `pg_auth_members` for the three logins: `SET true`, `INHERIT false`, `ADMIN false`, no
   `BYPASSRLS`, no direct table grants — compare against the local baseline in this log.
6. `npm run runtime:preflight` and `npm run auth:preflight`.

Only step 5 cannot be reproduced locally, because role membership options are cluster-level and this
sandbox's cluster is not Neon's.

---

## Post-merge finding S1-009 — MEDIUM (test fragility): a skip is not "nothing to do"

Surfaced by the first hosted run on `master` after merge (`4183ad3`), job "Database and identity":

```
not ok 1 - monthly: renewal invoice uses the monthly price and period
  error: 'false == true'      platform-settlement.test.mjs:282  assert.ok(r.renewals_created >= 1)
```

The same tree was green on the PR. It was not a flake and not a product defect.

### Root cause, proven deterministically

`run_subscription_renewals()` takes advisory lock **727002** and, if any other caller holds it,
returns immediately with:

```json
{"failed":0,"skipped":1,"renewals_created":0,"reason":"another renewal run is in progress"}
```

Reproduced by holding the lock from a second connection — no timing dependence:

```
with the lock held elsewhere, the sweep returns:
  {"failed":0,"ran_at":"…","reason":"another renewal run is in progress","skipped":1,"renewals_created":0}
assertion  renewals_created >= 1  =>  FAIL
```

Five suites call the sweep, and the harness runs test **files** with
`--test-concurrency=2`. So two sweep-calling files can overlap, and the one expecting work to be
done receives a skip instead. `--test-concurrency=1` removed the interference entirely (three
consecutive clean runs), which confirmed the mechanism.

### What changed, and what deliberately did NOT

- **Product unchanged.** Returning immediately with `skipped` is the documented contract
  (migration `20261203000089`) and is what stops two workers double-charging. Changing it to block or
  retry would trade a flaky test for a real concurrency risk.
- **Two call sites hardened** to treat a skip as a failure that names itself, rather than folding it
  into "there was nothing to renew":
  - `platform-settlement.test.mjs:282`
  - `section4-renewal-sweep.test.mjs:64`

  Verified by holding the lock while running section4 — it now reports
  `the first run was skipped: another renewal run is in progress` instead of the misleading
  `false == true`.
- **New regression suite** `tests/db/section1-r18-renewal-sweep-contention.test.mjs` (3 cases):
  a contended run reports a skip and its reason; a skip and a genuine no-op are **shaped
  differently**, so a caller can tell them apart; and the lock is released when the run ends.

### Regression result

`test:db` **973 / 973**, three consecutive runs, 0 fail. The three previously-failing/at-risk suites
pass individually (36/36, 5/5, 3/3).

### Note on the earlier local runs

Before the fix, four additional full-suite runs at default concurrency also passed. The interference
is timing-dependent and does not reproduce every time — which is exactly why the passing runs were
not evidence of absence, and why the mechanism was proven by holding the lock rather than by
re-running until it went green. A red check is a finding; a green one is not a proof of absence.

---

## R19 — Phase H: the two partial rows, and the test that had to be thrown away

The Phase H brief named two rows left PARTIAL by the Section 1 audit:

| row | claim | files |
|---|---|---|
| 1 | 84 DAL functions — "no per-function executed matrix" | `src/dal/*.ts` |
| 2 | 29 Server Action modules — "no per-action executed matrix" | `src/app/**/actions.ts` |

This round closed what is closable and, more importantly, **withdrew a false result** it produced
along the way.

### The false result, and why it matters

The first version of `tests/db/section1-phaseh-dal-matrix.test.mjs` called `receiptData(ctx, id)`
with a hand-built `SchoolCtx`. It reported **6/6 pass**. It was worthless, and it took two sabotages
to show it:

1. `finance_scope()` was replaced with a body that grants every active member the whole school
   ledger — **the test stayed green**.
2. `finance.view` was granted to 1,046 teacher roles — **the test stayed green**.

Cause: the hand-built ctx carried `perms: Set()` that the fixture, not the database, decided. The
assertion was therefore about the fixture. A test that cannot fail is worse than no test, so the file
was rewritten to drive the **database** — real roles, real grants, real policies — and every
assertion was falsified before being kept.

### What is now executed (6 cases, `tests/db/section1-phaseh-dal-matrix.test.mjs`)

| case | proves |
|---|---|
| H-1 | a teacher (no `finance.view`) sees **no** payment, receipt, invoice, verification row, and no row through the `invoice_balances` view |
| H-2 | the same teacher, granted `finance.view`, sees all of them — so H-1 measures the permission, not a broken fixture |
| H-3 | the owner sees them; a member of another school sees none |
| H-4 | a person with no membership sees nothing **and cannot insert a payment** |
| H-5 | the bursar sees the billed pupil and not the unbilled one (S4-06 at row level) |
| H-6 | a teacher keeps legitimate access to a pupil they teach — so H-1 is not "the teacher sees nothing at all" |

Falsification performed on the final version (each restored afterwards, verified by re-reading
`pg_proc`/`pg_class`):

| sabotage | caught by |
|---|---|
| `visible_student_scope()` widened to the whole school | H-5 ✗ |
| `finance_scope()` widened to every active member | **H-1 ✗** |
| `invoice_balances` `security_invoker=false` (the classic view leak) | **H-1 ✗**, and independently by existing R10-02 |

The third is worth recording: opening that view exposes the whole ledger to a teacher, and the
regression is already caught by `section1-cycle-r10-structural.test.mjs` → `R10-02 every view is
security_invoker`. **No product defect. Defense-in-depth confirmed.** All 3 views in `public` carry
`security_invoker=true` today.

### The two rows, assessed

**Row 1 (DAL) — PARTIAL, narrowed.** The pages that motivated the row are now covered at the
boundary they actually depend on: `finance/payments/[id]/page.tsx` calls `requireSchool()` with **no**
permission and then `receiptData()`; `invoiceDetail()` likewise carries no `need()` of its own. Both
are protected by RLS (`finance_scope()` keyed on the `finance.view` permission, not on a role name),
and H-1/H-2 prove it with real grants. **Not** a defect: a page-level guard would be belt-and-braces,
not a fix. The remaining DAL functions are still unexecuted, and are recorded as a coverage
limitation rather than dressed up as evidence.

**Row 2 (Server Actions) — assessed, no defect found.** 16 of 29 `"use server"` modules have no test
touching them. Each was read for its guard:

- all 5 uncovered **finance** modules are permission-gated (`finance.manage_fees`,
  `finance.record_payment`, `finance.approve_refund`, `settings.manage`, `requirePlatformAdmin`);
- `announcements` / `timetable` "missing" guards are thin wrappers (`publishAnnouncement` →
  `publishAnnouncementAction`, `removeSlot` → `deleteSlotAction`) that delegate to a gated action —
  the count is an artefact of counting `export async function`, not a gap;
- `notifications.markRead` is deliberately unguarded by permission because it scopes to
  `user_id = ctx.userId` in SQL: a caller can only mark their own notifications.

So the per-action _matrix_ is still absent (row 2 stays PARTIAL), but the security question it was
asked to answer is **PASS**: no uncovered action module performs an unauthorized write.

### Regression

`test:db` **973 / 973, 0 fail** (6 cancelled = tests calling `t.skip()`), matching baseline, plus the
6 new cases. `typecheck` and `lint` clean. Product code unchanged.

Hosted CI on `df80327` (PR **#79**, run **49004241958**): Quality, Database and identity, Production
build, Production browser acceptance, Security and repository policy, and Required checks — **all
PASS**. The new suite is therefore green against a freshly migrated database, not only against this
sandbox's. Evidence src: **hosted CI**.

### Section 1 status

**OPEN.** Row 1 and row 2 are narrowed/assessed, not closed, and Phases A–G are BLOCKED on Neon
access — see R20.

---

## R20 — Phase A: the existing Neon project is unreachable from this environment (BLOCKED)

The brief requires using the **existing** project `school-test-high-school` and not asking for a new
one. No new project is requested. What follows is proof that this environment cannot reach the
existing one, and exactly what would unblock it.

### Evidence (all commands run this round, local only)

| probe | result |
|---|---|
| `.env` / `.env.local` present | **no** — only `.env.example` |
| `NEON_*`, `PG*`, `DATABASE_URL*`, `DB_*` set in the environment | **none** |
| `neonctl` / `neon` on PATH | **not installed** |
| Neon connector available to this session | **unsupported** |
| `api.neon.tech` DNS | **does not resolve** |
| `neon.tech`, `console.neon.tech` DNS | resolve (the API host is allowlisted out) |
| Vercel connector `list_projects` | **Access denied** — token lacks the scope |
| repo references to `school-test-high-school` | **0** |

The project name is not evidence of identity in any case — the brief says so, and the repository
confirms it: the string appears nowhere. Project identity must come from authoritative metadata.

### What is needed to unblock Phases A–G

1. a connection string for the **direct/unpooled** host (migrations and admin), and one for the
   **pooled** host (app runtime), supplied as environment secrets — never pasted into the repo;
2. confirmation that the target is non-Production, with its **project ID**, **branch ID**, database
   name, host and Postgres version;
3. the runtime login name the app should use, and the migration/owner login name if they differ.

Even with those, the six documented verification commands are gated behind
`tests/db/require-disposable-target.mjs`: anything that is not a local/disposable target needs an
explicit, human confirmation. That gate is **not** to be bypassed — it is the thing standing between
an audit and a shared test database.

### Consequence

Phases B–G are **BLOCKED**, so the six-command evidence set cannot be produced this round and
**Section 1 stays OPEN**. This is a Neon-sandbox gap only. It says nothing about the Production
deployment guard issue, which remains a separate, owner-read item (`build.commitShort` at
`/api/health/variables`) and was not re-run here.

---

## R21 — Third-party Neon inspection triaged; four repository defects found in the verifier

The owner obtained an external Neon inspection of project `gentle-wave-01436184` (audit branch
`br-crimson-art-banjkljd`). It was checked against this checkout rather than accepted. Full detail:
**`docs/audit-loop/NEON-DECISION-MEMO-20261212.md`**.

**Confirmed (the serious one).** Neon is **53 migrations behind** master — 167 files exist, exactly 53
sort after the reported last-applied `20261203000070`. So every "Protected" verdict in that report was
measured against **pre-fix function bodies**, including `visible_student_scope()` and `finance_scope()`
(the function this branch's Phase H suite exercises). Those results are not evidence for master.

**Triaged.** Finding A (`authenticated` can read/write `schema_migrations`) is a **real exposure whose
cause is not in the repository** — no migration grants it, and a database built purely from migrations
grants only `postgres`. Environment drift; the origin must be found or it recurs. Finding B is
overstated: `20260101000001` already revokes default table/sequence/function privileges from `anon`,
`authenticated` and `public`; what remains is a migration-owner alignment question.

**Four repository defects the report did not find:**

| id | severity | defect |
|---|---|---|
| **D-1** | High | `verify:neon-runtime` probes the ledger **as the runtime login**, but the app reads it after `SET LOCAL ROLE authenticated`. The probe therefore **cannot see Finding A**. |
| **D-2** | High | `ledgerApplied < 45` against **167** migration files. This magic number is why a branch 53 migrations behind still reported `"status": "verified"`. Same weak `>= 45` in `section1-acceptance.test.mjs`. **No guard anywhere compares the ledger to the repository.** |
| **D-3** | Medium | `NEON-RUNTIME-EVIDENCE-RUNBOOK.md` says to expect `114 migration(s)` and `"rlsTables": 93` — both stale. An operator following it is told to accept the drift. |
| **D-4** | Medium | The supplied `DATABASE_TARGET_FINGERPRINT` (`2edaa834…7708`) does **not** reproduce under `src/lib/database-target.ts` for `neondb`/5432. A wrong value makes `verify:neon-runtime` fail closed on `target_expected_mismatch`. |

D-2 is the mechanism that allowed the drift to go unnoticed: it is not that nobody checked, it is that
the check was satisfied by a number nine times smaller than reality.

**Section 1 remains OPEN.** Decision memo issued; no schema, privilege or Production change made.
Awaiting the owner's approval for a third isolated branch to apply the 53 migrations.

---

## S1-010 — MEDIUM (production gate): the Vercel drift gate reads one namespace and misses the evidence

`master` run **49013208723** @ `728bbff` (merge of PR #79): Quality, Database and identity,
Production build, Production browser acceptance, Security and repository policy, and Required checks
**all PASS**. Only `Production deployment is built from master` fails, at its single step
`Vercel must report a check on this commit`.

**Reproduced and measured** (GitHub API, per commit):

| commit | Vercel **check-runs** | Vercel **status** (context `Vercel`) |
|---|---|---|
| `728bbff` master | **0** | `success` — "Deployment has completed" |
| `75bee79` master | **0** | `success` |
| `4183ad3` master | **0** | `success` |
| `61ae498` PR head | 1 (`Vercel Preview Comments`) | `success` |
| every master merge commit back to `c08d15c` (12 checked) | **0** | `success` |

The job filters only `github.rest.checks.listForRef`, so it cannot see a **commit status**. Vercel's
production deployment reports through the statuses API on this repository, with description
"Deployment has completed". The gate therefore fails **every** master merge regardless of whether
Vercel built it, and no deployments-API entries are created either (`?sha=` → `0`).

**Why this matters more than the individual failure.** A production safety gate that fails on every
merge teaches people to ignore a red master. That is worse than not having the gate, because the next
genuine failure looks identical to the last twelve false ones. The `Required checks` job correctly
excludes it (`needs: [quality, database, browser, security, build]`), so branch protection is
unaffected — but the signal is spent.

**NOT fixed, deliberately.** This is a Production safety guard. Weakening a guard to make it green is
the exact failure mode it exists to prevent, and the standing instruction is not to bypass these
without approval. Two candidate fixes, in order of preference:

1. **Verify the deployed commit directly** — read the production deployment's commit SHA (Vercel API,
   or `build.commitShort` at `/api/health/variables`) and compare it to the master head. That tests
   the property the gate actually cares about ("Production serves master's code") instead of a proxy
   for it. A check-run is a proxy that this repository has just proven unreliable in both directions.
2. **Accept a `success` status as evidence**, keeping check-runs as an alternative — minimal change,
   turns master green, but still does not prove *which* commit is deployed, so it would not have
   caught the original incident either.

Option 1 is the honest fix; option 2 is the cheap one. Neither should be applied without the owner's
decision.

**Still unproven:** whether Production is actually serving `728bbff`. Nothing in CI can answer that
from here; it needs `build.commitShort` read from `/api/health/variables` in a browser. This is
separate from — and unaffected by — the Neon audit.

---

## R22 — Second operator report triaged: two tooling premises are false, and the RPC totals do not reconcile

A second Neon-capable operator reported the pre-migration `audit-rpc-scope` result against PostgreSQL
17.12 for the 114-migration snapshot, plus three hosted findings, and stopped before migrating.

### Their numbers do not reconcile — and this is not an accusation, it is the same test as before

| claim | this repository, 167 migrations (`src: local-pg` / `src: repo`) |
|---|---|
| **113** authenticated-callable SECURITY DEFINER | **145** callable; 137 reach a guard; 8 documented-open; 0 unexplained |
| 110 reach a guard | 137 |
| 3 documented as intentionally open | **8** — `public_gateway_order`, `is_system_role`, `settle_verified_platform_order`, `attendance_record_matches_enrolment`, `_money_period_lock`, `money_period_is_closed`, `_money_periods_lock`, `grade_for_percentage` |
| 5 stale exception entries now guarded | **`staleDoc` counts entries of `DELIBERATELY_OPEN` that no longer exist as functions.** All 8 above still exist, so `staleDoc` should be **0**. A non-zero value means their copy of the script or the catalog differs from this tree |

`npm run audit-rpc-scope.mjs` prints these five lines itself; ask for that raw output rather than a
paraphrase. The previous operator's "256 / 185" also did not match. Three different totals across
three inspections is not three pieces of evidence — it is one unreliable instrument.

**Partial credit where it is due:** the ratio is right in shape — most callable definers do reach a
guard through delegation, and a small documented set is deliberately open. The disagreement is over
counts that the script prints directly, which is the cheapest possible thing to check.

### Premise 1 is false: `npm run migrate` does not need `psql`

They wrote that no usable server, **`pg_dump`**, **`psql`**, Docker or Podman was available, and
treated that as blocking `npm run migrate`. It is not:

- `scripts/migrate.mjs` imports `./lib/migrate.mjs`, which imports **`pg` — the Node driver**. There
  is no `child_process`, no `spawn`, no `psql`.
- `pg_dump` is only needed for the optional "before" schema snapshot. It is not required to migrate.

So "cannot migrate without psql" is a tooling assumption, never a finding. **`git clone` + `npm ci` +
two environment variables is the entire requirement.** This belongs in the handoff as a warning,
because it is the second time a capable operator has stopped one command short of the work.

### Premise 2 is false: a hosted target needs a fingerprint, not an acknowledgement

They may have read `MIGRATION_ALLOW_UNVERIFIED_TARGET` and concluded that a non-local target cannot
be migrated. `scripts/migrate.mjs` says the opposite: that escape hatch is **local-only by design**,
and a remote target is migrated by supplying **`DATABASE_TARGET_FINGERPRINT`**:

```bash
export DATABASE_TARGET_FINGERPRINT="$(npx tsx scripts/print-db-fingerprint.mts "$DATABASE_URL_UNPOOLED")"
DATABASE_URL_UNPOOLED=... npm run migrate
```

That is the documented path. Nothing about it requires a bypass.

### The pooling finding is a false negative, and instructing them to enable it would be wrong

They report pooling "disabled on `main`, the audit branch and the upgrade branch" and the pooled test
therefore not performed. Measured here: **`target.pooled` is `/‑pooler\./` on the host, nothing more.**
Two consequences:

1. **`main` is Production.** Enabling pooling on it to satisfy an audit test is a Production change.
   Refuse this; it must never be instructed.
2. Pooling on **a branch** is not "switch on a feature" — it is **connect through that branch's
   `-pooler` host** (Neon is PgBouncer in transaction mode). If a branch has no pooler endpoint, that
   is a branch-capability answer, not a project setting to flip.

What they actually need to report is **which host they connected to**. "Pooler: disabled" is not a
SQL-reachable fact; it is a property of the URL they chose.

### The ledger finding is real, and now there is a second consequence

`authenticated` holding all four privileges on `public.schema_migrations` (their item 1) is consistent
with the earlier report and is **confirmed absent from the repository** — no migration grants it
(R21). Two things follow:

- Their own `audit-rpc-scope` ran as **PG 17.12**; mine run as **16.16**. If they used
  `DATABASE_URL` with the app credentials, and if the app role can read the ledger, then **any role
  that can write the ledger can affect what the migration runner thinks it has applied**.
- **Therefore: audit and migrate as the owner, never as `authenticated`.** Added to the handoff.

### Their stop decision was correct

They did not apply SQL by hand, did not fabricate a `verified` verdict, did not change a Production
pooling setting, and left the branch at 114/167 with no schema or data change. That is the right call,
and the memo should say so plainly.

### What remains genuinely impossible for any assistant without database access

`pg_dump` snapshots, `npm run migrate` against the branch, the exact ledger comparison, post-migration
ACL/RLS evidence, pooled isolation, and populated two-school attacks. All of those need the branch's
connection strings and a Node toolchain — both of which are routine for a CI job and were apparently
absent from their sandbox.

---

## R23 — Verified target, and the thing that will actually stop the hosted migration

The second operator confirmed the honest state: Neon `br-delicate-art-baon2l6e` still reads **114**
rows, `npm run migrate` was **not** run, no schema change made. That is the correct answer to the
question and it is now unambiguous.

Two measured facts that shape the next run.

### The 114 are the PREFIX, so the runner's checksum check is satisfied

`20261203000070` is the lexicographically greatest applied name, and the 53 pending files all sort
**after** it. `scripts/lib/migrate.mjs` re-hashes only **already-applied** files and throws
`Migration integrity failure: … checksum changed after application` on a mismatch. Because every
applied file is still in the tree unchanged, that check passes. **Nothing blocks on checksums.**

### The blocker: the runner refuses any non-SUPERUSER owner, and Neon's owner is not SUPERUSER

```js
if (role.rolsuper === true) return { ok: true };
return { ok: false, reason: `role ${name} is not SUPERUSER, so it cannot complete the migration plan …` };
```

Measured:

- `MIGRATION_DENIED` lists `anon`, `authenticated`, `better_auth_runtime`, `maintenance_service`,
  `settlement_service`, `sms_service`, `service_role`, `app_runtime`. **`neondb_owner` is not on it.**
- The gate admits **only** `rolsuper===true`. `neondb_owner` on Neon is a plain login with
  `CREATEROLE` at most. The gate's error text already says CREATEROLE "is not enough".
- **There is no override flag.** `MIGRATION_ALLOW_UNVERIFIED_TARGET` is a *target* gate, not a role
  gate, and it is local-only.

So `DATABASE_URL_UNPOOLED=<neondb_owner> npm run migrate` fails **before the first DDL statement**,
by design, with `Not an authorized migration owner`. The operator will hit this and may read it as a
project failure. It is not.

### Why this gate may be over-broad — with the evidence

The gate's justification is: *"the migrations create the worker roles and grant them to the migration
role."* Measured against **the 53 pending files**:

- **zero** `create role` statements;
- **zero** `grant <worker_role> to <login>` statements.

Every grant-bearing migration (`20261130000012`, `…15`, `20261201000001`, `20261203000018`,
`…00069`) is **already applied**. So for this specific 53-file run the justification does not hold.

That is *not* permission to bypass the gate — it is a repository decision. Two honest options:

1. **Preferred.** Run the 53 through CI against Neon, using a connection role that satisfies the gate
   as written. If Neon's `neondb_owner` cannot satisfy it, this becomes a real, reviewable finding
   about the runner: either the gate should accept *ownership of the objects being altered*, or the
   migration must be run by a role Neon will not provide — and then the whole "self-hosted runner"
   premise needs revisiting.
2. **If a gate change is approved**, it must be narrow: accept a non-superuser **only** when the plan
   contains no `create role` and no role-membership grant, decided by inspecting the pending files —
   not by an environment flag. Plus a regression test proving a CREATEROLE-only owner is still
   refused when the plan *does* contain role work.

**Do not** solve this by hand-applying SQL, and **do not** add a bypass variable.

### Also measured, for the operator's benefit

- The runner reads **`DATABASE_URL_UNPOOLED`** only (`const url = process.env.DATABASE_URL_UNPOOLED`).
  Setting `DATABASE_URL` will not move it.
- It refuses a pooled host outright: *"Refusing pooled migration URL; use Neon's direct
  DATABASE_URL_UNPOOLED"*. So the hosting provider's direct host is mandatory.
- Target proof is **`DATABASE_TARGET_FINGERPRINT`**, generated by
  `npx tsx scripts/print-db-fingerprint.mts "$DATABASE_URL_UNPOOLED"`. The value supplied earlier
  (`2edaa834…`) is not reproducible and must not be reused (D-4).
