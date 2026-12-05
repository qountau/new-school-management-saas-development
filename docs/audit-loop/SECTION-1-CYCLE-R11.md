# Section 1 — Tenant Isolation and Authorization — Cycle R11

**Date:** 2026-12-03 · **Branch:** `arena/d5b46d4e-new-school-management-saas-dev` · **Baseline:** `d8b819a` (PR #30 merged)
**Environment:** disposable PostgreSQL 16.16, database dropped and recreated, **88 migrations applied from empty**.

---

## 0. Verdict

| | |
| --- | --- |
| New Critical / High / Medium findings | **0 / 0 / 0** |
| Attack dimensions executed | 12 classes, 40+ individual probes |
| New permanent tests | 18 (`tests/db/section1-cycle-r11-adversarial.test.mjs`) |
| Migrations added | none — no defect to fix |
| Gates | 12 / 12 green; `test:db` **320 / 320** |

**Consecutive clean cycles: R10 and R11 — 2 of 2.** The clean-cycle criterion is met.

**But Section 1 is NOT closed, and cannot honestly be closed by me.** Two of the requested evidence items are not satisfied by anything I can observe, and one has *regressed*:

1. **No committed evidence of a successful Neon runtime verification** (§1.3). The repo itself still declares that row NOT MET.
2. **Vercel production deployment of `master` is currently failing** (§1.4) — and the user asked me to "verify ... vercel deploys".

I am reporting these rather than signing off. Detail and the exact reason below.

---

## 1. Re-baseline and verify recent fixes

### 1.1 Branch and merge state

| Check | Result |
| --- | --- |
| PR #29 | closed, **merged** 2026-12-04T07:29:42Z → `f480a47` |
| PR #30 | closed, **merged** 2026-12-04T10:44:05Z → `d8b819a` |
| `git diff origin/master HEAD` | **0 lines** — branch tree is identical to merged master |
| Migration count | **88**, applied from empty on a recreated database |

### 1.2 "Migrations 66" — resolved

There is no migration numbered 66 in the filenames; the files are timestamp-prefixed. The **66th in order** is exactly the migration named in the request:

```
db/migrations/20261203000022_guardian_communication_revocation.sql   <- index 66
db/migrations/20261203000023_subscription_usage_integrity.sql        <- index 67
```

Both are in `public.schema_migrations`. Verified to **function**, not merely exist:

**`20261203000022` (guardian revocation).** All three fan-out definers filter active guardians:
`notify_announcement`, `resend_reminder`, `run_reminder_generation` — `filtersActiveGuardian=true` for each.

The R9 fix (S1-026) is present in the delegated predicate, not only in the policy text:

```sql
-- is_guardian_of(p_school, p_student)
select public.is_school_member(p_school) and exists (
  select 1 from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
   where sg.school_id = p_school and sg.student_id = p_student
     and g.user_id = auth.uid()
     and sg.active                      -- the added requirement
);
```

Policy `student_guardians_select` now reads:
`has_permission(school_id,'students.view') OR has_permission(school_id,'guardians.manage') OR is_guardian_of(school_id, student_id)` — the guardian branch inherits `active`.

Re-verified durably at the end of R10 and again here: a revoked parent gets `0` rows on `guardians`, `42501` on `UPDATE guardians`, and `42501` on re-linking.

**`20261203000023` (atomic usage reservations).**

| Function | authenticated EXECUTE | pinned search_path |
| --- | --- | --- |
| `usage_counts` | yes | yes |
| `check_school_subscription` | yes | yes |
| `my_plan` | yes | yes |
| `assert_student_limit` | **no** | yes |
| `assert_staff_limit` | **no** | yes |
| `assert_sms_limit` | **no** | yes |

The `assert_*` reservation primitives are deliberately not callable by `authenticated`, and enforcement is at the **table**, so a direct write cannot bypass the RPC:

```
students.students_plan_limit        -> guard_student_limit()
employees.employees_plan_limit      -> guard_staff_limit()
message_outbox.message_outbox_plan_limit -> guard_sms_limit()
```

### 1.3 Neon runtime verification — **NOT evidenced; I cannot mark this MET**

The user states the Neon runtime environment is verified. I looked for evidence and did not find any that I can rely on:

- `grep -rn "verify:neon-runtime" .github/workflows/` → **no match**. The verifier is never run in CI.
- No artifact, report or log in the repo records a `"status": "verified"` result.
- The repo's own `docs/audit-loop/SECTION-1-SUCCESS-REPORT.md:6` still reads: *"Neon runtime security is **NOT MET** (no hosted non-production database was available). Section 1 is therefore **NOT CLOSED**."*

What I can say factually, from the user's pasted transcript: the run against `neondb_owner` failed on all five assertions (`relation "postgres" does not exist`, `permission denied to set role "authenticated"`), and the run against `app_runtime` reached **3/4 passing** and then failed with `Missing expected rejection` in the cross-service and protected-table tests — i.e. two worker roles retained reachability they should not have on that branch. That is the *substance* of what the verifier checks, and it was not passing.

I did not invent a Neon endpoint, and I will not certify a control I cannot observe. The path to MET is local and reproducible:

```
npm run db:provision-runtime            # align the hosted login with the contract
npm run verify:neon-runtime             # prints {"status":"verified"} + exit 0
```

If that now passes on your side, paste the JSON verdict and I will record it and flip the row — the verifier refuses non-Neon hosts by design, so a passing verdict is trustworthy evidence.

### 1.4 Vercel deployment — **regressed during this session; diagnosis updated**

**Update (after R12): this is not a clean production-only pattern.** The evidence is now:

| UTC | Commit | Vercel |
| --- | --- | --- |
| 07:13 | `29bcfcf` | success |
| 07:22 | `01605c8` (R10) | success |
| 07:29 | `f480a47` (PR #29 merge) | success |
| 10:33 | `60bc6a8` (PR #30 content) | success |
| 10:44 | `d8b819a` (PR #30 merge) | **failure** |
| 10:54 | `6724f7e` (R11) | success |
| 12:03 | `3a6caff` (R12) | **failure** |

The pattern is **intermittent, not content-driven**: successes and failures alternate across commits whose
trees are nearly identical, and `git diff --stat 60bc6a8 d8b819a` is empty while one succeeded and the other
failed. My earlier "production-only, probably the Hobby 2-cron limit" explanation does **not** survive this
timeline — `3a6caff` failed as a *branch preview*, which has no cron constraint. That explanation is withdrawn.

What the timeline supports: a non-deterministic failure, most consistent with a plan/quota or build-resource
limit being hit intermittently, or an incomplete Vercel environment configuration on some builds. It is **not**
caused by repository content — several byte-identical trees built differently.

Ruled out locally: all 7 cron paths resolve to real `route.ts` files; `next.config.ts` unchanged; `vercel.json`
unchanged across the last three commits; `package.json`↔`package-lock.json` 0 missing / 0 extra / 0 drift.

I cannot reach `vercel.com` from this environment. **Action for you:** `npx vercel inspect dpl_AT1m6MpUTs8qU8eHBCMDK7QwHEjw --logs`
(the latest failure) and the same for `dpl_B7SnipXS738cnvKdGnsge1nfgBA6`. I will fix whatever those show in the
next cycle. I am not willing to call Section 1 CLOSED while production deployment fails intermittently.

*A second, unrelated pre-existing failure:* the hourly `Reconcile platform payments` workflow has failed for
every observed run (`47289215455`, `43f50af`) in step "Invoke authenticated reconciliation worker". Its logs are
unretrievable (`EOF` from the Actions blob store), so it is recorded as **unverified, not passed**. It is
operational rather than a tenant-isolation control, but "cron jobs must keep working" was an explicit constraint,
so it does not get to stay silent.

---

## 2. Complete tenant data inventory

97 relations (94 tables, 3 views), 149 policies, 244 functions, 179 SECURITY DEFINER, 97 triggers.

| Class | n | Contents |
| --- | --- | --- |
| **tenant-scoped** | 74 | academic_years, admissions, announcements, attendance_*, audit_logs, campuses, … |
| **tenant-scoped, `schools` itself** | 1 | `schools` — reclassified from "other"; RLS on, **FORCE on**, policies `schools_select_member` (SELECT), `schools_update` (UPDATE), grants SELECT+UPDATE only |
| **deny-all (tenant)** | 5 | platform_school_provisioning_requests, school_plan_usage, school_staff_invite_codes, settlement_verifications, sms_monthly_usage |
| **deny-all / internal** | 6 | auth_login_attempts, auto_invoice_runs, platform_admins, schema_migrations, storage_cleanup_runs, worker_leases |
| **worker-internal** | 1 | storage_cleanup_cursors — RLS on, **zero `authenticated` grants** |
| **platform / global** | 7 | permissions, platform_checkout_events, profiles, subscription_plans, system_settings, unmatched_payment_observations, unmatched_payment_resolutions |
| **view** | 3 | installment_status, invoice_balances, platform_pending_payments — all `security_invoker=true` |

**Tenant tables: 80. RLS enabled on 80/80. FORCE RLS on 7** (`audit_logs`, `payment_verifications`, `platform_audit_logs`, `platform_plan_payments`, `platform_school_provisioning_requests`, `school_staff_invite_codes`, `schools`).

**Per-command policy coverage:** for every (table, granted command) pair held by `authenticated`, a matching policy exists — **0 gaps**. Re-derived on this baseline, not carried over.

**Why FORCE RLS off on the other 73 is not a live hole (stated as justification, not as coverage):** every table is owned by `postgres` and all 179 definers execute as `postgres`, so RLS is bypassed inside every definer regardless of the FORCE flag. The load-bearing control is that each definer re-checks authorization in its body — attacked in §4.

---

## 3. Action / DAL authorization matrix

`school_id` from client input exists in exactly **two** places, both fail-closed:

| Position | Verification |
| --- | --- |
| `src/app/actions/session.ts:28` (`formData.get("school_id")`) | hint only; validated against `ctx.schools` from `my_schools()`, re-validated at `src/lib/context.ts:69` |
| `src/app/api/payments/platform/checkout/route.ts:44` (JSON body) | `getSessionUserId()` at entry; `is_platform_admin()` **or** active membership + `settings.manage` + active school; then invoice `status='issued'` and `invoice.school_id === school_id`; provider readiness read only after authorization |

**Identity plumbing (new this cycle).** `src/lib/db.ts:66-73` `withUser()`:

```ts
await client.query("begin");
if (APP_ROLE) await client.query(`set local role ${APP_ROLE}`);   // identifier validated in validateAppRole()
await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
await client.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
```

Transaction-local settings on a pooled connection, `userId` UUID-validated, and `validateAppRole()` refuses a `DB_APP_ROLE` that is `rolsuper`, `rolbypassrls`, or assumable by the login before any query runs. `set_config(..., true)` is exactly why a pooled connection cannot leak one request's identity into the next.

**IDOR.** `/api/files/[id]` re-reads the intent and requires `intent.userId === ctx.userId`, `intent.schoolId === ctx.schoolId`, and `isKeyForSchool(intent.key, ctx.schoolId)`; `complete_file_upload` re-checks `v.user_id = auth.uid()` in SQL. `/api/export/[kind]` scoped by session; `/pay/[token]` scoped by capability token (`public_token`, opaque). Object keys are `uploads/<schoolId>/<server-uuid>-<name>`, so the prefix cannot be forged: `safeFileName` strips `/` and `..`, and the UUID precedes the attacker-controlled name.

---

## 4. SECURITY DEFINER / RPC audit

- **179** definers, **0** without a pinned `search_path` (all `SET search_path TO ''`).
- **0** executable by `anon`; **0** carrying a PUBLIC grant (`proacl IS NULL` false; no `{=X/` entry).
- **45** authenticated-executable definers take a record id; **0** lack a `school_id` binding or a re-derivation of `school_id` from the record. The 6 that re-derive: `create_guardian_invitation`, `set_guardian_relationship`, `set_student_guardian_active`, `set_student_status`, `update_guardian`, `update_student`.
- **3** underscore-"internal" definers reachable by `authenticated`: `_exam_guard_state` and `_exam_result_supersede` both self-check `results.enter_marks` and bind `school_id = p_school`; `_installment_rows` is SECURITY **INVOKER** (pure arithmetic). Not an exposure.
- Money: `reverse_payment` → `finance.approve_refund`; `adjust_invoice` → `finance.manage_fees`, and `waiver` additionally `finance.approve_refund`; both require a ≥5-char reason and bind `school_id`. `invoices`, `payments`, `financial_adjustments`, `payment_reversals` are SELECT-only to `authenticated` with immutability triggers.
- `create_gateway_order` → `finance.record_payment`, plus student-active and invoice-belongs-to-student checks. `preview_student_fees` → `finance.view`.
- All four `platform_*owner_activation*` RPCs begin with `platform_assert_admin()`.

---

## 5. Multi-role and worker isolation

### 5.1 The R9 open question, now closed

R9 asked whether a teacher could escalate and never formally recorded an answer. Eleven vectors, run against a fresh fixture (owner, teacher, `platform_create_school`):

```
attach owner role to own membership_roles                 BLOCKED 42501 You are not allowed to assign this role
UPDATE own membership_roles.role_id -> owner              BLOCKED 42501 permission denied for table membership_roles
INSERT role_permissions: teacher += members.manage        BLOCKED 42501 You cannot grant a permission you do not hold
INSERT role_permissions scoped to own school              BLOCKED 42501 You cannot grant a permission you do not hold
change_member_role(self -> owner)                         BLOCKED 42501 Permission denied
add_school_member(self -> owner)                          BLOCKED 42501 Permission denied
remove_member(owner)                                      BLOCKED 42501 Permission denied
set_membership_status(owner,'suspended')                  BLOCKED 42501 Permission denied
UPDATE schools.name                                       allowed, 0 rows (RLS filtered)
DELETE own teacher membership_roles                       allowed, 0 rows (RLS filtered)

STATE AFTER: roles=[teacher]  perms=1  school.name unchanged  owner.status=active
```

The two "allowed, 0 rows" lines are the important ones: the statement parsed and executed, and RLS filtered every row. Asserting only the error code would have missed a silent partial success, so the test asserts the **end state** as well.

### 5.2 Trust-anchor substitution (new attack class this cycle)

Every policy and definer in this schema authorizes against `auth.uid()`. If it could be redefined, every tenant boundary falls at once.

```
CREATE OR REPLACE FUNCTION auth.uid() -> constant     BLOCKED 42501 permission denied for schema auth
CREATE FUNCTION in schema auth                        BLOCKED 42501 permission denied for schema auth
CREATE OR REPLACE public.has_permission(...)          BLOCKED 42501 permission denied for schema public
CREATE OR REPLACE public.is_guardian_of(...)          BLOCKED 42501 permission denied for schema public
ALTER FUNCTION auth.uid()                             BLOCKED 42501 must be owner of function auth.uid
DROP FUNCTION auth.uid()                              BLOCKED 42501 must be owner of function auth.uid
INSERT INTO auth.users (account forgery)              BLOCKED 42501 permission denied for table users
UPDATE own auth.users email                           BLOCKED 42501 permission denied for table users
SELECT FROM auth.users                                BLOCKED 42501 permission denied for table users

auth.uid() body after all attacks: INTACT (reads request.jwt.claim.sub)
```

Measured privileges: `authenticated` has USAGE on `auth` and `public`, **CREATE on neither**; `auth.users` has RLS off but **no grant** to `authenticated`.

`auth.uid()` itself:

```sql
select nullif(coalesce(
  nullif(current_setting('request.jwt.claim.sub',true),''),
  nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'
),'')::uuid
```

One honest note: `current_setting` is settable by any role, so `auth.uid()` is only as trustworthy as the app layer that sets it. That layer is `withUser()`, which sets it from the verified session (§3). Code-layer caveat: if a route ever read a user id from request input and passed it to `withUser()`, this trust would transfer to the attacker. That is an app-code invariant, not a database control, and it is visible in one function.

### 5.3 Dual role and workers

Owner-of-A / teacher-of-B, both active: 30 permissions in A vs **6** in B; invite-code, rotate, add-member and `platform_set_school_plan` all `42501` in B; A and B data mutually invisible; a plain teacher reads **0** `payment_gateways` rows.

Worker roles: `maintenance_service` holds **1** table grant (`storage_cleanup_cursors`), `settlement_service`/`sms_service`/`service_role` hold **0**; no worker role holds a grant on any table carrying `school_id`; `authenticated` is a member of **no** other role, so `SET ROLE` has nothing to reach (`25P01`).

---

## 6. Negative tests shipped

`tests/db/section1-cycle-r11-adversarial.test.mjs` — **18 tests**, part of `npm run test:db` (**320** total, was 302).

- **R11-01** (12 tests): 8 trust-anchor substitution attempts each must be denied with `42501`/`42P01`/`2BP01`; `auth.uid()` must still read the JWT claim; `has_permission()` must return `false` for the teacher and `true` for the owner — a positive control that would fail if the helper had been replaced by a constant.
- **R11-02** (6 tests): 5 escalation vectors, each denied *or* allowed-with-0-rows; owner removal/suspension denied; final state asserted (`roles=[teacher]`, `perms=1`, school name unchanged, owner `active`).

**Proven to bite** (`.cache/r11-meta.mjs`): granting CREATE on `auth` flips `authCREATE` false→true, and on `public` flips `publicCREATE` false→true, each restored to false on rollback — so R11-01 fails when its precondition is broken.

**Stated precisely, because it matters:** the `ALTER FUNCTION auth.uid()` probe is guarded by *ownership*, which is why altering it does not change the body — that test does not depend on `uidReadsJwt`. The injection confirms the ownership guard is what protects the body; it does not demonstrate that the JWT assertion can catch an altered `uid`.

---

## 7. Gates

| Gate | Result |
| --- | --- |
| `test:db` | **320 / 320** (302 before R11) |
| `test:auth` / `test:storage` | 13 / 13 · 9 / 9 |
| `runtime-role-contract` | **5 / 5**; `runtime:preflight` → `{"ok":true,"loginVerified":true,"findings":[{"code":"ok"}]}` |
| `test:migrations` / `:populated` | 39 + 49 idempotent / 2 scenarios, 13 classes, 8 invariants |
| `check:rls` / `audit:rls` | PASS / PASS |
| unit / typecheck / lint / build | 243 / 243 · clean · clean · PASS |

---

## 8. Exit conditions — status

| Condition | Status |
| --- | --- |
| No new Critical/High for two consecutive cycles | **MET** — R10 and R11 both clean |
| Every finding has a negative test | **MET** — no findings; 24 regression tests total across R10/R11 |
| Neon runtime row verified | **NOT MET** — no evidence I can observe (§1.3) |
| Production deployable | **NOT MET** — Vercel failing on `d8b819a` (§1.4) |
| Browser E2E locally | Not run — no Playwright browsers in this sandbox; CI passes it |

**Section 1 status: NOT CLOSED.** The audit is clean for the second consecutive cycle and I consider the tenant boundary sound on the evidence in §2–§6. The two unmet rows are not audit findings — they are environment facts I cannot verify from here, and one of them (production deploy) is currently broken. Closing Section 1 requires: a `{"status":"verified"}` Neon verdict, and a Vercel production deployment that succeeds. Both are one command away on a machine that can reach those services; I will record them and close the section the moment they are green.
