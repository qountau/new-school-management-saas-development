# Section 1 — Tenant Isolation and Authorization — Cycle R9

**Date:** 2026-12-03 · **Branch:** `arena/d5b46d4e-new-school-management-saas-dev` · **Baseline:** `fee1d98` (PR #27 merged)
**Scope:** the mandated six steps, executed end to end against a **recreated** disposable PostgreSQL 16.16 database migrated through the real pipeline (`npm run migrate` → 88 migrations).
**Verdict:** one **High** defect found and fixed (S1-026). Section 1 remains **NOT CLOSED** — this is not a clean cycle.

---

## 0. Finding

| ID | Severity | Defect | Fixed in |
| --- | --- | --- | --- |
| **S1-026** | High | `guardians_select` granted a **revoked** guardian continued read access to their own guardian record (name, phone, email, occupation, address), because the policy trusted `guardians.user_id` without consulting `student_guardians.active`. | `db/migrations/20261203000044_revoked_guardian_contact_access.sql` |

Pinned by `tests/db/section1-cycle-r9.test.mjs` (5 tests; test 2 failed before the migration).

---

## 1. Re-baseline and verify recent fixes (step 1)

PR #27 is **merged** into `master` as `fee1d98`; the working branch matches it. The database was dropped and recreated, then migrated from empty — so nothing below rests on a hand-patched schema.

| Check | Evidence |
| --- | --- |
| `20261203000022_guardian_communication_revocation.sql` | present in `public.schema_migrations`; `notify_announcement`, `resend_reminder`, `run_reminder_generation` all exist and filter `sg.active` |
| `20261203000023_subscription_usage_integrity.sql` | present in `public.schema_migrations`; `usage_counts`, `assert_student_limit`, `assert_sms_limit` exist, and the last two have **no** `EXECUTE` grant for `authenticated` |
| `20261203000043_staff_invite_capability_scope.sql` (R8) | present; `school_staff_invite_codes` exists with RLS forced and zero authenticated grants |

---

## 2. Complete tenant data inventory (step 2)

`.cache/r9-force.mjs` — 94 base tables, **106 relations** and **156 policies** total (regenerating `docs/audit-loop/SECTION-1-CATALOG.local.json`).

* Tenant-scoped (carry `school_id`): **79** tables.
* `relrowsecurity = true` on all 79 → **0 failures**.
* **`relforcerowsecurity = true` on only 6 of 79** → 73 tables have FORCE RLS off.
* All 94 tables are owned by `postgres`, and all **179** `SECURITY DEFINER` functions run as `postgres`.

**Why the 73 are not a defect here, stated precisely:** because the definer owner is `postgres`, RLS is *bypassed* inside every definer function — FORCE RLS would not change that, so "FORCE RLS is off" is **not** itself a tenant-isolation hole. It matters only in the hypothetical where the owner is not a superuser, and it is not a control this schema relies on. The real control is that every definer re-checks authorization in its body; that is what step 4 attacks. Recording it honestly rather than claiming FORCE RLS coverage the schema does not have.

## 3. Action / DAL authorization matrix (step 3)

`school_id` provenance swept across the whole source tree. Exactly **two** surfaces accept it from a request, both previously known and both fail-closed:

| Surface | Position | Result |
| --- | --- | --- |
| `src/app/actions/session.ts:28` | `formData.get("school_id")` | hint only, validated against `ctx.schools` from `my_schools()`, re-validated at `src/lib/context.ts:69` |
| `src/app/api/payments/platform/checkout/route.ts:44` | JSON body | authz before use: admin **or** active membership + `settings.manage` + active school, then invoice `status='issued'` **and** `invoice.school_id === school_id`; provider config read last |

Everything else derives the tenant from `ctx.schoolId` / `ctx.school.schoolId`.

## 4. `SECURITY DEFINER` audit (step 4)

Rather than pattern-matching, `.cache/r9-guardgraph.mjs` resolves the call graph: of **111** authenticated-executable definers, only two cannot reach any authorization primitive within four hops — `is_system_role` (a boolean classifier used inside already-guarded policies) and `settle_verified_platform_order` (below). **0 cross-tenant escapes** on the 102-function attack harness re-run.

`settle_verified_platform_order(text)` / `settle_verified_gateway_order(text)` are executable by `authenticated` and perform no `auth.uid()` check. They are **capability RPCs**: the caller must present a settlement token, and `settlement_verifications` has **no** `SELECT` grant for `authenticated` and `issue_settlement_token` has **no** `EXECUTE` grant for `authenticated`, so a tenant cannot mint one (`src/lib/payments/platform-settlement.ts:104` mints it under `settlement_service` and rotates role back). A valid token is a server-minted proof that the provider confirmed that amount for that order — accepting it is the design. Not a finding; recorded because it is the only unguarded writer.

Permission-graph integrity checked independently: `membership_roles` and `role_permissions` carry **composite, school-pinned** FKs (`(school_id, membership_id)`, `(school_id, role_id)`), so a role or membership from another tenant cannot be attached. Cross-tenant inserts fail `42501 You are not allowed to assign this role` / `You cannot grant a permission you do not hold`.

Permission **construction** (`role_permissions` INSERT) requires `roles.manage`, which only the owner role holds, and it is gated by `guard_role_permission_change` (cannot grant a permission the actor lacks) and `is_system_role` (system templates immutable). A `school_admin` — which does hold `settings.manage` — still gets `42501` on `role_permissions`. So attaching `settings.manage` to the teacher role (verified working, `.cache/r9-roleesc.mjs`) is **owner-only delegation**, not escalation.

## 5. Multi-role and worker isolation (step 5)

| Check | Result |
| --- | --- |
| Tables granted to workers | `maintenance_service` → **1** (`storage_cleanup_cursors`), `settlement_service` → **0**, `sms_service` → **0**, `service_role` → **0**. **No tenant table is granted to any worker role.** |
| Worker-executable definers | 16 / 10 / 5 respectively; **none takes a tenant parameter** — they are deliberate system-wide batches, so a worker cannot be aimed at a chosen school |
| `SET ROLE` from an app session | all targets `25P01` on an honest non-superuser connection (`.cache/role-honest.mjs`, unchanged) |
| Two-school user | suspended membership grants nothing; `my_schools()` reports it `suspended` |

## 6. Cross-tenant write sweep — a dimension previous cycles never ran

Read isolation was tested before; **writes** were not. `.cache/r9-write2.mjs` gives School B real rows (including `payment_gateways` with its API secret and a `student_guardians` link) and attacks each from School A's owner:

```
payment_gateways UPDATE by PK        blocked (0 rows)
payment_gateways DELETE by PK        blocked (0 rows)
payment_gateways INSERT for B        42501
student_guardians DELETE B link      blocked (0 rows)
student_guardians UPDATE B link      blocked (0 rows)
student_guardians INSERT for B       42501
membership_roles DELETE B role       blocked (0 rows)
role_permissions INSERT for B        42501
class_subjects INSERT / DELETE       42501 / blocked (0 rows)

rows written across tenants: 0
B gateway api_key after attack: "B-KEY"
B guardian links after attack: 1
```

Still clean after the R9 fix.

---

## 7. S1-026 — the defect, in full

**Policy as it existed** (`db/migrations/20260101000005_students_guardians.sql:233`):

```sql
create policy guardians_select on public.guardians for select to authenticated
  using (
    public.has_permission(school_id, 'students.view')
    or public.has_permission(school_id, 'guardians.manage')
    or ((user_id = auth.uid()) and public.is_school_member(school_id))   -- trusts the pointer
  );
```

`set_student_guardian_active(p_student, p_guardian, p_active)` flips `student_guardians.active` and **deliberately leaves `guardians.user_id` attached** so staff can re-link the record. Every other guardian-derived predicate in the schema checks `active` — `is_guardian_of`, `my_guardian_student_ids`, `can_view_student_finance`, and the `student_guardians`, `students`, `message_outbox` and `notifications` policies. **`guardians_select` was the only one that did not** (`.cache/r9-revoked.mjs`, the sole `checksActive=false` hit).

**Exploit** (`.cache/r9-guardian-revoked.mjs`, as a `parent` with an empty permission set):

```
before revocation:  select full_name, phone, address from public.guardians where id=<own>  -> 1 row
                    {"full_name":"Revoked Parent","phone":"+255700111222","address":"12 Secret Lane"}
set_student_guardian_active(<child>, <guardian>, false)
after  revocation:  same query                                                             -> 1 row   <-- LEAK
                    is_guardian_of(<school>,<child>)  -> false
                    my_guardian_student_ids(<school>) -> {}
```

**Attack vector.** Any guardian the school removes from a child — a separated parent, a former emergency contact, an account the school revoked after a dispute — keeps a guaranteed read of that adult's contact record and keeps learning that the record still exists, from the table that models the removal. The student-data half of revocation does work; only the adult's own record leaked.

**Scope, measured not assumed** (`.cache/r9-revoked-reach.mjs`): the revoked parent saw **no** `students`, `student_guardians`, `invoices`, `attendance_records`, `exam_results`, `notifications`, `message_outbox` or `student_documents` rows, and **no other family's** guardian. Graded **High**, not Critical, for that reason.

**Fix** (`20261203000044`): the self-service branch now requires an active link to a student in the same school. Staff branches are byte-for-byte unchanged, so staff keep full visibility after revocation and re-linking works exactly as before.

**Negative tests** (`tests/db/section1-cycle-r9.test.mjs`):

| Test | Pins |
| --- | --- |
| the link is active: the parent sees its own record and its child | positive control — the pre-revocation state still works |
| AFTER revocation the guardian row is no longer readable | `0` rows by id, by unfiltered scan, by `count(*)`, and by predicate; helpers agree |
| revocation did not damage the record or the other family | row survives with `user_id` intact; cross-family read still denied both ways; an active guardian still reads its own |
| re-linking restores access | revocation is reversible |
| staff with `guardians.manage` still read the record after revocation | the fix does not blind staff |

---

## 8. Gates (all re-run after the fix, fresh database)

| Gate | Result |
| --- | --- |
| `tests/db/section1-cycle-r9.test.mjs` | **5 / 5** (test 2 failed before the migration) |
| `npm run test:db` | **296 / 296**, 0 skipped (291 before this cycle) |
| `npm run test:auth` / `test:storage` | 13 / 13 · 9 / 9 |
| `npm run test:migrations` | PASS — 39 base + **49** upgrade, idempotent |
| `npm run test:migrations:populated` | PASS — 2 scenarios, 13 row classes, 8 invariants |
| `npm run check:rls` / `audit:rls` | PASS · PASS (`No application table operation depends on bypassing RLS`) |
| `npm test` (unit) | **243 / 243** |
| `typecheck` / `lint` / `build` | clean · clean · PASS (48/48 pages) |
| Cross-tenant write sweep after fix | 0 rows written, B intact |
| Cross-tenant read sweep after fix | no leaks |

## 9. Not claimed

* **Section 1 is NOT CLOSED.** Consecutive clean cycles = **0** (R6 Critical, R7 2×High+Medium, R8 2×High, R9 1×High).
* **Neon runtime row still NOT MET** — unchanged.
* FORCE RLS is off on 73 of 79 tenant tables. Documented in §2 with the reason it is not load-bearing under a `postgres` definer owner, **not** silently omitted. If the runtime owner ever stops being superuser, this becomes live.
* `message_outbox.claim_token` is readable by the guardian the message was addressed to (`.cache/r9-claim.mjs`). It is not exploitable: the consuming RPC `report_sms_delivery_owned` has no `EXECUTE` grant for `authenticated` and fails `42501`. Defence-in-depth only; not fixed, recorded.
* `early_payment_applications.discount_rule_id` and `late_fee_applications.rule_id` are unpinned tenant→tenant FKs, but both tables are `SELECT`-only to clients so a cross-tenant rule cannot be injected; the consuming definers always re-derive the rule for the row's own school.
* Populated-row read proof still excludes `uploaded_files` / `student_documents` / `upload_reservations` (CHECK constraints reject synthetic rows).
* Browser E2E not run locally (no Playwright browsers in this sandbox).
