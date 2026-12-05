# Section 1 — acceptance success report

**Date:** 2026-12-03
**Branch:** `arena/d5b46d4e-new-school-management-saas-dev` (uncommitted; no PR, no deployment)
**Target:** disposable local PostgreSQL 16.16 on loopback + a CI-equivalent restricted runtime login
**Verdict at the time of writing:** six of the seven requested evidence items were reproduced and passing; **Neon runtime security was NOT MET** (no hosted non-production database was available). Section 1 was therefore **NOT CLOSED**.

> **Update — 2026-12-05 (Cycle R14).** The Neon row has since been MET: the operator ran
> `npm run verify:neon-runtime` against a real hosted staging branch and attached a
> `{"status":"verified","findings":[]}` artifact (fingerprint `02788e5f…2af20`,
> `implicitTableGrants: 0`, `rlsTables == rlsEnabled == 93`, `tenantTablesOwnedByLogin: 0`,
> 114 migrations). Production deployment is also green on three consecutive `master`
> commits. Every exit condition is MET and **Section 1 is CLOSED**.
>
> See `docs/audit-loop/SECTION-1-CYCLE-R14-FORMAL-CLOSING-CYCLE.md` for the full record,
> including **S2-052**: the verifier that produced that artifact could print a false
> `verified` with an unenforced privileged-function list. That was fixed before the verdict
> was accepted, and §3.2 of R14 explains why the artifact still supports the verdict. The
> rows below are preserved as written, because they are the record of that cycle.

This report answers one question only: for each evidence item the user listed, what was reproduced, where, and what did the assertion actually observe? Every row below names a real test that was executed in this session. Nothing here is inferred from source reading alone, and no provider, production database or hosted environment was contacted.

---

## 1. How to reproduce

```bash
# disposable local PostgreSQL 16 (trust auth, loopback only, throwaway database)
export DATABASE_URL='postgres://postgres@127.0.0.1:55432/shuledesk_section1_test'
export DATABASE_URL_UNPOOLED="$DATABASE_URL"
export RUNTIME_DATABASE_URL='postgres://shuledesk_app_test@127.0.0.1:55432/shuledesk_section1_test'
export AUTH_DATABASE_URL='postgres://better_auth_runtime:better_auth_runtime@127.0.0.1:55432/shuledesk_section1_test'
export BETTER_AUTH_SECRET='<build/test-only secret>' APP_URL='https://example.invalid'
export DB_APP_ROLE=authenticated

npm run migrate                    # 84 forward-only migrations
npm run test:migrations            # fresh install + supported (empty) upgrade + idempotent re-run
npm run test:migrations:populated  # populated + adversarial upgrade of an existing database
npm run test:db                    # 265 tests, includes the seven acceptance rows
npm run check:rls && npm run audit:rls
```

The acceptance map alone:

```bash
npx tsx --test tests/db/section1-acceptance.test.mjs   # 7 suites / 20 tests
```

---

## 2. Evidence item → test → observation

### 2.1 Examination isolation — **PASS**

> School A teacher denied access to School B examination data.

File: `tests/db/section1-acceptance.test.mjs`, suite `acceptance: examination isolation` (3 tests).

| Test | What it actually observed |
| --- | --- |
| direct reads of School B exams and exam results return nothing | `select … from public.exams where school_id = B` and the `exam_results` equivalent return **0 rows** for an A teacher; the same queries for A return the seeded rows. |
| exam RPCs refuse the foreign exam before revealing its existence or status | `set_exam_status(B, examB, …)` → `42501 permission denied`; `enter_exam_marks(B, examB, …)` → `42501`; `set_exam_status(B, examA_id, …)` → `P0002 not found`, i.e. the *same* error for an id that exists in A, so status is not disclosed. |
| published results of School B are invisible to an unrelated signed-in user | `portal_can_view_published_exam(B, examB, studentB)` → `false` for an unrelated signed-in user, while the linked guardian of B's own student receives `true`. |

Row 2.1 covers **cross-tenant** isolation. Cycle R6 added the complementary control for *within-tenant integrity* of the same artefacts (`S1-020`, `tests/db/section1-cycle-r6.test.mjs`): a marks clerk can no longer forge a published mark by writing `exam_results` directly, approve or publish an exam by direct `UPDATE`, re-open a published exam, or record an out-of-range mark for a subject the class does not teach. Before migration 85 the first four of those succeeded.

Supporting evidence: `tests/db/section1-tenant-boundaries.test.mjs` ("teacher can read own exam but not another school's exam by id or list", "exam status RPC denies cross-school callers before revealing status or existence", "guardians can read only current published results for their linked child"). This closes **S1-001** (migration 68, teacher scoping), **S1-008** (migration 73, `set_exam_status` checked permissions after the fetch) and **S1-009** (migration 74, portal users could read unpublished marks).

### 2.2 Announcement authorization — **PASS**

> Unauthorized user cannot trigger notification fan-out.

Suite `acceptance: announcement authorization` (2 tests), plus the positive control inside the same block.

| Test | What it actually observed |
| --- | --- |
| a member of another school cannot fan out School B's announcement | owner-A, teacher-A and a signed-in outsider all call `notify_announcement(B, annB)` → `42501 permission denied`; `count(*) from notifications where school_id = B` is **unchanged** before and after all three attempts (no partial fan-out). |
| a permission-free parent cannot fan out even their own school's announcement | a parent of A calling `notify_announcement(A, annA)` → `42501`; notification count unchanged. Owner-A calling the same function for the same announcement **succeeds and creates > 0 notifications** — the positive control that the function still works. |

This closes **S1-002**: migration 68 replaced `notify_announcement` so it re-validates the tenant and a publish permission before the lookup and the fan-out.

### 2.3 Subscription isolation — **PASS**

> School A cannot inspect School B's subscription or usage.

Suite `acceptance: subscription isolation` (3 tests).

| Test | What it actually observed |
| --- | --- |
| subscription, plan and usage RPCs refuse a foreign school | `check_school_subscription(B)`, `my_plan(B)`, `usage_counts(B)`, `school_access_state(B)` → `42501 permission denied`. `school_plan_usage` has no `authenticated` grant at all, so a direct read is `42501` rather than an empty list. `mark_lapsed_subscriptions_past_due()` (worker-only) → `42501`. |
| the subscription tables are not readable across tenants | cross-tenant selects on `school_subscriptions`, `school_plan_usage`, `sms_monthly_usage` return **0 rows**. |
| tenant reads never mutate the billing state of the caller's own school | calling `check_school_subscription(A)` as a tenant returns `past_due` **without** changing `school_subscriptions.status` — the read path no longer writes. |

This closes **S1-003** (migration 72, order/subscription visibility) and **S1-017** (migration 82, `check_school_subscription` writing on a tenant read path).

### 2.4 Guardian revocation — **PASS**

> Revoked guardian cannot receive newly dispatched child-specific messages.

Suite `acceptance: guardian revocation` (3 tests), plus a real two-connection race file.

| Test | What it actually observed |
| --- | --- |
| a fresh child-specific message is not queued for a revoked guardian | after revoking the link, `send_message(A, student, …)` raises `P0002 "The student has no active guardians recorded"` — nothing is enqueued. |
| a message queued while active is withheld from the worker after revocation | a message queued before revocation is still visible to the guardian's own read *before* revocation; after revocation the claim **and** the child-specific `notifications` row are hidden (`n: 0`), and `begin_sms_delivery` → `false`. |
| a revocation applied after the claim blocks the provider attempt | claim, then revoke, then `begin_sms_delivery` → `false`; the row ends `failed` with `delivery_started_at = null`; nothing reaches `accepted`. |

Concurrency evidence beyond the transactional tests:

- `tests/db/sms-revocation-concurrency.test.mjs` — **revocation first**: the worker's `begin_sms_delivery` blocks on the link row (`pg_blocking_pids` observed), the revocation commits, delivery returns `false`, nothing is sent.
- `tests/db/sms-revocation-dispatch-order.test.mjs` (new) — **delivery start first**: claiming does **not** fence the school's revocation (no blocking), an already-authorized attempt is not silently rewritten back to queued, and no *second* attempt is authorized after revocation.
- `tests/db/sms-dispatch-revocation-app.test.mjs` — the **real** `dispatchSmsOutbox` under the restricted `sms_service` login with a fetch double: a revoked message produces no provider call; a restored, authorized message reaches the double exactly once and is marked `accepted`.

Honest boundary: once a request has left for the provider it cannot be recalled. That is stated as a boundary, not as a guarantee. This closes **S1-004**: migration 69 revalidates the active guardian link at claim time and again at delivery start.

### 2.5 Database security — RLS, grants, function ACLs, role memberships — **PASS**

> RLS, grants, function ACLs, role memberships tested.

Suite `acceptance: database security posture` (4 tests).

| Test | What it actually observed |
| --- | --- |
| every public table enables RLS; tables reachable by the app role are policy-backed | catalog query over `pg_class`/`pg_policies`: **0** reachable tables without row security and without a policy. |
| anonymous and app roles cannot reach privileged worker or finance functions | 12 privileged functions (SMS claim/begin/report, settlement cleanup/claim/reconcile, auto-invoicing, reminders, lapse marking, …) are **not** executable by `authenticated`; the one exception, `settle_verified_gateway_order`, is token-gated by design and is proven separately in `tests/db/section1-cycle-r4.test.mjs`. |
| worker and auth logins are non-privileged, NOINHERIT and scoped | `authenticated`, `anon`, `settlement_service`, `maintenance_service`, `sms_service`, `better_auth_runtime` are all **not** superuser, **not** `bypassrls`, **not** `createrole`. |
| every table operation performed by the app role is policy-backed (audit script parity) | own-school write succeeds while the same statement against a foreign school is refused — the static `npm run audit:rls` claim is exercised dynamically. |

`shuledesk_app_test` (the production-equivalent login) observed directly: `rolsuper=false`, `rolbypassrls=false`, `rolinherit=false`, `rolcanlogin=true`, **no** direct table grants, and memberships exactly `authenticated, settlement_service, maintenance_service, sms_service` — all with `inherit false, set true, admin false` (`tests/db/runtime-role-contract.test.mjs`, 5/5).

### 2.6 Migration safety — **PASS**

> Fresh installation and supported upgrade tests passed.

| Command | Result |
| --- | --- |
| `npm run test:migrations` | **PASS** — 39 prerequisite/base migrations apply to an empty database, then **45** upgrade migrations, then a re-run applies **0**; the upgraded `issue_settlement_token` signature equals the canonical contract. |
| `npm run test:migrations:populated` (new) | **PASS** — 2 scenarios, 13 row classes preserved, 8 post-upgrade invariants. |

The populated proof is the one that matters for "supported upgrade", because the empty-database test cannot notice data loss:

- **Scenario A — populated upgrade.** Rows are seeded on the 39-migration base schema (school, membership, role, academic year, student, guardian and link, subject, exam, result, invoice, line item, payment, announcement), then upgraded to HEAD. Every row class is still present exactly once, the invoice total is unchanged (`150000.00`), the ledger has 84 rows, the security-critical objects from this audit exist (`payments_gateway_provenance_only` trigger, `void_invoice`, `adjust_invoice`, `claim_guardian_invitation`, `can_edit_support_ticket`, `mark_lapsed_subscriptions_past_due`, `settle_verified_gateway_order`, `record_payment`), a seeded **cash** payment is **not** reported as gateway-verified, and RLS is enabled on 92 tables with the tenant rows still readable to their own school after the upgrade.
- **Scenario B — adversarial upgrade.** The database is seeded with the exact pre-fix shapes (a legacy payment marked "Confirmed by the payment gateway" with no gateway order, a voided invoice, a revoked guardian link, a suspended staff membership) **before** upgrading. Afterwards: no row is dropped to satisfy a new constraint, the voided invoice keeps its line items and void reason, the revoked link stays revoked, the suspended membership stays suspended **and holds no permissions**, and the new trigger **rejects a fresh forged `gwo:` payment** with `22023 Unknown gateway settlement for this order` — proving the upgrade actually closes S1-014 rather than only adding an object.

`tests/db/section1-acceptance.test.mjs` also asserts the ledger has no duplicate `schema_migrations` names, ≥ 45 applied, and that the six objects this audit introduced exist in the installed schema.

### 2.7 Neon runtime security — **NOT MET**

> Actual non-production Neon role and ACL checks completed.

**This item is not satisfied and is not claimed.** No Neon project, branch, endpoint or runtime login was available to this session, and none was invented. A local PostgreSQL server — even one with the same restricted login and the same ACLs — is **not** evidence about Neon: hosting-level details (actual role ownership, Neon's default-privilege behaviour, per-branch connection pooling, extension availability) are exactly what the user asked to have verified, and a substituted target would prove nothing about them.

What was delivered instead is the instrument to perform the check, built to fail closed:

```bash
RUNTIME_DATABASE_URL='postgres://<runtime-login>:…@<branch>-pooler.<region>.aws.neon.tech/<db>' \
DATABASE_URL_UNPOOLED='postgres://<operator>@<branch>.<region>.aws.neon.tech/<db>' \
DATABASE_TARGET_FINGERPRINT='<approved hash>' \
npm run verify:neon-runtime
```

- It runs **one read-only transaction** (`begin read only`), reads no business rows, writes nothing.
- It **refuses** a non-`*.neon.tech` endpoint (observed: `not_a_hosted_neon_endpoint`, exit 2) and refuses to emit `verified` without `DATABASE_TARGET_FINGERPRINT`.
- It emits sanitised JSON containing no host, user, database or secret (a redaction self-check aborts the report if any leaks).
- The checks it performs: login is the session user, `rolcanlogin`, not `rolsuper`/`rolbypassrls`/`rolinherit`/`rolcreaterole`/`rolcreatedb`/`rolreplication`; exact memberships (`authenticated`, `maintenance_service`, `settlement_service`, `sms_service`) with `set true`, `inherit false`, `admin false` and no extras; **0** implicit table grants; `public.students` and `better_auth."user"` unreadable; the migration ledger unreadable to the runtime login (count taken from the operator connection); RLS enabled on every tenant table and **none** owned by the login; and no privileged worker function executable by `authenticated`.

Its logic was exercised against the local lab with an explicit `ALLOW_NON_NEON_LAB=1` switch, which returns the status `lab_only_not_neon` — never `verified` — so the switch cannot be mistaken for Neon evidence. On this lab target the findings were: NOINHERIT login, exact four memberships, **0** implicit grants, **92/92** RLS tables, **0** tenant tables owned by the login, **0** privileged functions executable as `authenticated`, 84 migrations applied.

Owner action required to close this row: run the command above against an empty non-production Neon branch with the runtime login, and attach the JSON output.

---

## 3. Gate summary (this session, after the R2–R5 fixes)

| Gate | Result |
| --- | --- |
| `npm run test:db` | **282 / 282** pass, 0 skipped |
| `tests/db/section1-acceptance.test.mjs` | **20 / 20** pass (7 suites = the 7 evidence rows) |
| `npm run test:migrations` | PASS — 39 base + 47 upgrade, canonical contract, idempotent |
| `npm run test:migrations:populated` | PASS — 2 scenarios, 13 row classes, 8 invariants |
| `npm run check:rls` | PASS |
| `npm run audit:rls` | PASS |
| `npm run test:auth` | **13 / 13** |
| `npm run test:storage` | **9 / 9** |
| `npm test` (unit) | **243 / 243** |
| `npm run typecheck` | clean |
| `npm run lint` | clean |
| `npm run build` | PASS (production, https `APP_URL`) |
| `tests/db/section1-cycle-r6.test.mjs` | **9 / 9** (6 failed before migration 85) |
| `tests/db/section1-cycle-r7.test.mjs` | **8 / 8** (5 failed before migration 86) |
| `npm run verify:neon-runtime` | fails closed on a non-Neon target (correct behaviour; **row 7 unmet**) |

Cycle R6 (`S1-020`) ships in **PR #25** — 9/9 checks green, `MERGEABLE`/`CLEAN`, awaiting review. PR #24 was merged as `3cc35d8` before the R6 commit existed.

## 4. What this report does NOT prove

- It does not prove the deployed (Neon/Vercel) database matches these definitions. Deployed-definition drift for migrations 68–84 is still unverified.
- It does not prove any browser journey. There is no Chromium in this sandbox and the Playwright download hosts are not allowlisted, so E2E evidence for these changes does not exist.
- It does not prove complete authorization coverage. The catalog snapshot covers 105 relations / 244 functions; the per-function SECURITY DEFINER sweep, and the object/route/DAL/action matrices, are still partial.
- It does not establish that no further defects exist. Ten findings were reproduced so far (S1-014 … S1-023). R6 added a **Critical** one (S1-020, forged published exam results by direct table write); R7 added two High (S1-021 revocation-blind fan-out, S1-023 staff announcements reaching guardians) and one Medium (S1-022 cross-tenant last-owner oracle). No clean cycle has yet been demonstrated consecutively.

**Section 1 remains NOT CLOSED.** The blocking items are the real Neon run and the clean-cycle criteria.
