# Section 1 — Tenant Isolation and Authorization — Cycle R10

**Date:** 2026-12-03 · **Branch:** `arena/d5b46d4e-new-school-management-saas-dev` · **Baseline:** `29bcfcf` (PR #28 merged)
**Scope:** the mandated six steps, executed end to end on a **recreated** disposable PostgreSQL 16.16 database migrated from empty (88 migrations).
**Verdict:** **no new Critical/High defect.** First cycle in the audit to end without one. Section 1 is nonetheless **NOT CLOSED** — the exit condition requires *two consecutive* clean cycles, and this is one.

---

## 0. Outcome

| | |
| --- | --- |
| New Critical / High / Medium findings | **0 / 0 / 0** |
| Attack dimensions exercised this cycle | 15 |
| Structural invariant tests added | 6 (`tests/db/section1-cycle-r10-structural.test.mjs`) |
| Migrations added | none — no defect to fix |
| Gates | 12 / 12 green, `test:db` **302 / 302** |

Carried forward, unchanged and still open: **Neon runtime row NOT MET**; FORCE RLS off on 73/79 tenant tables (justified below, not claimed as coverage).

---

## 1. Re-baseline and verify recent fixes (step 1)

PR #28 is **merged** as `29bcfcf`; the working branch matches it. Database dropped, recreated, migrated from empty.

| Check | Evidence |
| --- | --- |
| `20261203000022_guardian_communication_revocation.sql` | in `public.schema_migrations`; `notify_announcement`, `resend_reminder`, `run_reminder_generation` exist and filter `sg.active` |
| `20261203000023_subscription_usage_integrity.sql` | in `public.schema_migrations`; `usage_counts`, `assert_student_limit`, `assert_sms_limit` exist; the latter two have **no** `EXECUTE` for `authenticated` |
| R8 + R9 fixes still effective | `school_staff_invite_codes` exists, RLS forced, zero authenticated grants; `guardians_select` still carries the `sg.active` requirement added by `20261203000044` |

---

## 2. Complete tenant data inventory (step 2)

`.cache/r10-inv.mjs` — **97 relations** (94 tables + 3 views), **156 policies**, regenerated into `docs/audit-loop/SECTION-1-CATALOG.local.json`.

```
tenant                    74   academic_years, admissions, announcements, attendance_*, campuses …
deny-all(tenant)           5   school_plan_usage, school_staff_invite_codes, settlement_verifications,
                               sms_monthly_usage, platform_school_provisioning_requests
deny-all/internal          6   auth_login_attempts, auto_invoice_runs, platform_admins,
                               schema_migrations, storage_cleanup_runs, worker_leases
platform/global            7   permissions, platform_checkout_events, profiles, subscription_plans,
                               system_settings, unmatched_payment_observations,
                               unmatched_payment_resolutions
view                       3   installment_status, invoice_balances, platform_pending_payments
other                      2   schools, storage_cleanup_cursors
```

* Tenant tables: **79** — `school_id` present on all, `relrowsecurity = true` on **all 79**.
* `relforcerowsecurity = true` on **6**: `audit_logs`, `payment_verifications`, `platform_audit_logs`, `platform_plan_payments`, `platform_school_provisioning_requests`, `school_staff_invite_codes`.
* **Per-command coverage (new this cycle):** for every (table, granted command) pair held by `authenticated`, a matching `SELECT`/`INSERT`/`UPDATE`/`DELETE`/`ALL` policy exists — **0 gaps**. This closes the step-2 requirement that policy coverage be enumerated per command, not assumed.
* **Views (new this cycle):** all 3 are `security_invoker=true` and none references a base table the caller cannot read, so none can launder RLS.

**Why FORCE RLS off on 73 tables is not a live hole:** every table is owned by `postgres`, and all 179 definers execute as `postgres`. RLS is therefore bypassed *inside* every definer regardless of FORCE, which means FORCE RLS is not the control this schema relies on. The control is that each definer re-checks authorization in its body — attacked in step 4. Recorded, not claimed.

---

## 3. Action / DAL authorization matrix (step 3)

`school_id` from client input — exactly **two** surfaces, both previously known and both fail-closed on this baseline:

| Position | Result |
| --- | --- |
| `src/app/actions/session.ts:28` (`formData.get("school_id")`) | hint only; validated against `ctx.schools` from `my_schools()`; re-validated at `src/lib/context.ts:69` |
| `src/app/api/payments/platform/checkout/route.ts:44` (JSON body) | `getSessionUserId()` at entry; `is_platform_admin()` **or** active membership + `settings.manage` + active school (lines 78–95), then invoice `status='issued'` and `invoice.school_id === school_id`; provider readiness read only after authorization (line 98) |

Every server action and API route was enumerated (`.cache/r10-routes.mjs`) and each unflagged one inspected by hand:

* Flagged but correctly pre-auth: `login`, `register`, `beginReauthentication`, `requestReset`, `confirmPasswordReset`, `/api/health`, `/api/auth/[…all]`.
* Flagged but gated by delegation or token: `publishAnnouncement` → `publishAnnouncementAction` → `requireSchool("announcements.manage")`; `approveStaffRequest`/`rejectStaffRequest` → `reviewStaffRequest` → `requireSchool("members.manage")`; `removeSlot` → `deleteSlotAction` → `requireSchool("academics.manage")` + `where school_id = $1`; `/api/payments/platform/webhook` → `bearerMatches(authorization, secret)` (line 22); `poll-status`/`status/[token]` → capability token; cron routes → `CRON_SECRET`.
* **No action or route lacks an authorization gate.**

**IDOR:** `/api/files/[id]` — `src/dal/files.ts` re-reads intent and rejects unless `intent.userId === ctx.userId`, `intent.schoolId === ctx.schoolId` and `isKeyForSchool(intent.key, ctx.schoolId)`; `downloadUrl` scopes `school_id = $1 and id = $2 and deletion_status='active'` and re-checks the key prefix. `complete_file_upload` re-verifies `v.user_id <> auth.uid()` in SQL. `/api/export/[kind]` and `/pay/[token]` unchanged and scoped by session/capability.

**Object-key forging (new angle tested):** `isKeyForSchool` is a prefix test, so `safeFileName` was audited for a path that could produce another school's prefix. It strips `/` and collapses `..`, and `buildObjectKey` places the *server-generated UUID* before the name — `uploads/<own schoolId>/<uuid>-<name>` — so the prefix cannot be moved. The `REFERENCE` is also enforced by a database `CHECK`.

---

## 4. `SECURITY DEFINER` audit (step 4)

* **179** definers; **0** without a pinned `search_path` (all `SET search_path TO ''`, so every reference is schema-qualified).
* **0** definers execute as a role reachable by `anon`; **0** carry a PUBLIC grant (neither `proacl IS NULL` nor an explicit `{=X/…}` entry).
* **111** authenticated-executable definers resolved through the **call graph** (not a regex): only 2 reach no authorization primitive — `is_system_role` (a boolean classifier used inside already-guarded policies) and the token-gated `settle_verified_*` pair, whose tokens no tenant can mint (`settlement_verifications` has no `SELECT`; `issue_settlement_token` no `EXECUTE` for `authenticated`).
* **45** authenticated-executable definers take a record id; **0** lack either a `school_id` binding or a re-derivation of `school_id` from the record itself (6 use the re-derivation pattern: `create_guardian_invitation`, `set_guardian_relationship`, `set_student_guardian_active`, `set_student_status`, `update_guardian`, `update_student`).
* **No `anon`-executable definer exists** (the `anon`-reachable list is entirely `pgcrypto` and SECURITY INVOKER trigger/helper functions).
* **3 underscore-prefixed "internal" definers are reachable by `authenticated`** — `_exam_guard_state`, `_exam_result_supersede` (both self-check `results.enter_marks` and bind `school_id = p_school`), and `_installment_rows` (SECURITY INVOKER, pure arithmetic). Not an exposure.
* Money RPCs verified line by line: `reverse_payment` requires `finance.approve_refund`, `adjust_invoice` requires `finance.manage_fees` **and** additionally `finance.approve_refund` for `waiver`; both require a ≥5-char reason and bind `school_id = p_school`. `create_gateway_order` requires `finance.record_payment` and validates student/invoice membership. `preview_student_fees` requires `finance.view`.
* `invoices`, `payments`, `financial_adjustments`, `payment_reversals` are **SELECT-only** to `authenticated` (immutability triggers on the latter two), so the money ledger cannot be written outside the RPCs.

**One hypothesis tested and disproved:** that a definer with a mutable `search_path` could be hijacked via a shadowing schema. All 179 pin it, and policy expressions are stored pre-parsed regardless. Recorded so it is not re-tested.

---

## 5. Multi-role and worker isolation (step 5)

A user who is **owner of School A and only teacher of School B** (both memberships active) — the asymmetric case previous cycles did not build:

```
my_schools: [A:active, B:active]      perms in A: 30      perms in B: 6
B: my_school_invite_code            -> 42501 Permission denied
B: rotate_school_invite_code        -> 42501 Permission denied
B: add_school_member                -> 42501 Permission denied
B: platform_set_school_plan         -> 42501 Platform administrator access required
B: payment_gateways (SELECT)        -> 0 rows    (verified against a plain teacher: also 0)
B: school_memberships               -> 0 rows
B: UPDATE schools / DELETE membership_roles -> 0 rows affected
reverse (B's owner into A)          -> 0 rows
```

No bleed in either direction. Worker roles: `maintenance_service` holds **1** table grant (`storage_cleanup_cursors`), `settlement_service`/`sms_service`/`service_role` hold **0**; **no worker role holds any grant on a table carrying `school_id`**; `authenticated` is a member of no other role, so `SET ROLE` has nothing to reach (`25P01`).

---

## 6. New dimensions attacked this cycle

| Dimension | Method | Result |
| --- | --- | --- |
| Cross-tenant **writes** on composite-key tables | A's owner rewrites B's `payment_standalone`… `payment_gateways`, `student_guardians`, `membership_roles`, `role_permissions`, `class_subjects` | **0 rows**, B's secret intact |
| **Un-revocation** — can a parent undo its own revocation? | parent attempts `UPDATE student_guardians SET active=true`, `DELETE`, `INSERT`, `set_student_guardian_active(true)`, `UPDATE guardians SET user_id` | all blocked (`0` rows / `42501`); link stays revoked |
| **Quota bypass** — plan limits only in the RPC? | `students_plan_limit`/`employees_plan_limit`/`message_outbox_plan_limit` triggers → `guard_student_limit` → `_adjust_capacity` | enforced at the **table**, not just the RPC |
| **Global settings tampering** | `system_settings` grants | `SELECT` only; contents are three non-secret flags |
| **Object-key forging** | `safeFileName` + prefix check | not forgeable (UUID precedes the name) |
| **Path-shadowing a definer** | unpinned `search_path` search | 179/179 pinned |
| **`anon` reach into definers** | `has_function_privilege('anon',…)` | 0 |
| **Platform provisioning** | `platform_claim_*`, `platform_reconcile_*`, `platform_report_*` | all `platform_assert_admin()` |
| **Grade leakage to another parent** | `report_card`, `portal_can_view_published_exam`, `exam_results` RLS | guardian-checked |
| **Receipt/token IDOR** | `/api/files/[id]`, `/pay/[token]`, poll-status | intent-bound / capability-bound |
| **Plan/billing self-service** | `platform_set_school_plan`, `check_school_subscription` | admin-only / read-only |
| **Profile enumeration** | `profiles_select_comembers` → `can_view_profile` | requires `members.manage` or `staff.view` on a shared school |
| **Unmatched-payment cross-school** | `unmatched_payment_observations`/`_resolutions` policies → parent `unmatched_payments` policy | inherits the RLS of the parent table |
| **Deny-all table bypass** | 5 tenant tables with no authenticated grant | reachable via definer only |
| **Action/route gate coverage** | full enumeration of 20 action files + 17 routes | no ungated surface |

---

## 7. What was added — structural tests, not new fixes

`tests/db/section1-cycle-r10-structural.test.mjs` (6 tests) makes two properties permanent that previously were facts about today's schema, verified by hand once per audit:

1. **Every definer pins `search_path`**; **no definer is executable by `anon`**; **no definer carries a PUBLIC grant** (both encodings: `proacl IS NULL` and an explicit `{=X/…}`).
2. **Every view is `security_invoker`** — the RLS-laundering guard.
3. **No worker role holds a grant on a `school_id` table**, and **`authenticated` is a member of no other role**.

These were **verified to bite**, not assumed (`.cache/r10-meta.mjs`): injecting an unpinned definer, an owner-mode view, and a definer with default PUBLIC ACL each flipped the corresponding check from 0 to 1 and back to 0 after rollback.

Two of my own assertions were wrong on first write and were corrected rather than loosened:
* `proacl::text LIKE '%=X/%'` matched the healthy owner grant `{postgres=X/postgres}` — 181 false positives. Replaced with the accurate pair (`proacl IS NULL` / `{=X/`).
* A missing `FROM` alias in the worker-grant query.

---

## 8. Gates

| Gate | Result |
| --- | --- |
| `tests/db/section1-cycle-r10-structural.test.mjs` | **6 / 6**, proven to fail on injected regressions |
| `npm run test:db` | **302 / 302**, 0 skipped (296 before this cycle) |
| `test:auth` / `test:storage` | 13 / 13 · 9 / 9 |
| `test:migrations` / `:populated` | 39 + 49, idempotent / 2 scenarios, 13 classes, 8 invariants |
| `check:rls` / `audit:rls` | PASS / PASS |
| unit / typecheck / lint / build | 243 / 243 · clean · clean · PASS (48/48) |

---

## 9. Exit-condition status

* **Clean cycles (no new Critical/High): 1** — this one. The requirement is **two consecutive**, so Section 1 remains **NOT CLOSED**.
* **Neon runtime row: NOT MET** — no Neon endpoint or runtime login exists in this environment; `verify:neon-runtime` fails closed.
* Browser E2E not run locally (no Playwright browsers in this sandbox); CI runs it and it passes.
* Honest limitation carried forward: populated-row read proof still excludes `uploaded_files`, `student_documents` and `upload_reservations` (CHECK constraints reject synthetic rows).
* Honest limitation new this cycle: for 79 tenant tables the write sweep exercised 5 composite-key tables and the ordinary-key tables; the 5 deny-all tenant tables are unreachable to `authenticated` by grant, so they were verified by grant inspection, not by a row-level write attempt.
