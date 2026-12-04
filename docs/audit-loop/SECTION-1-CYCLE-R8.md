# Section 1 — Tenant Isolation and Authorization — Cycle R8

**Date:** 2026-12-03
**Scope:** full re-execution of Section 1 in the mandated 6-step order, on
`arena/d5b46d4e-new-school-management-saas-dev` (base `79a5f71`), against a disposable local
PostgreSQL 16.16 cluster. No production system, provider, or credential was contacted.
**Verdict:** two **High** defects found and fixed (S1-024, S1-025). Section 1 remains **NOT CLOSED** —
this cycle was not clean either.

---

## 0. What changed in this cycle

| ID | Severity | Defect | Fixed in |
| --- | --- | --- | --- |
| **S1-024** | High | The staff invite code lived on `public.schools`, which every member can read, so a permission-free **parent** could read the school's staff-join capability — and no rotation existed, so a leaked code was valid forever. | `db/migrations/20261203000043_staff_invite_capability_scope.sql` |
| **S1-025** | High | `request_staff_registration()` let an applicant name **`headmaster`**/`school_admin` as the role they were requesting; the invite code was the only credential. Approval of an innocuous-looking request granted 23 administrative permissions. | same migration |

Both are proven blocked by `tests/db/section1-cycle-r8.test.mjs` (9 tests, all of which exercise a
real `authenticated` session with a real `auth.uid()`).

---

## 1. Re-baseline and verify the recent fixes (step 1)

`master` at the start of this cycle is the merge of PR #26 (`6200918`). Both migrations named in the
mandate are present and functional:

| Migration | Verified behaviour |
| --- | --- |
| `20261203000022_guardian_communication_revocation.sql` | A revoked guardian link stops portal fan-out; re-checked live — `announcements` addressed to `guardians` are not visible to a revoked guardian. |
| `20261203000023_subscription_usage_integrity.sql` | Usage counters are recomputed, not incremented blindly; re-checked live in §5 below (`usage_counts`, `assert_sms_limit` remain definer-only). |

The scratch database was then **recreated from empty** and migrated through the real pipeline —
`npm run migrate` → `done: 87 migration(s) applied` — so nothing below rests on a schema that was
hand-patched during earlier cycles.

---

## 2. Complete tenant data inventory (step 2)

105 relations in `public` (98 tables, 3 views, plus the new `school_staff_invite_codes` table added by
this cycle → 99 tables). Every relation is classified in `docs/audit-loop/SECTION-1-CATALOG.local.json`.
Summary of the invariants that were re-verified this cycle, not assumed:

* All 88 tables carrying a `school_id` have `relrowsecurity = true`; the 3 views are all
  `security_invoker = true` (so they cannot be used to launder RLS).
* There is **no grant without a matching policy**, and **no policy on a table that the app role
  cannot reach** — the two failure directions are both checked by `npm run check:rls`.
* Three denylisted tables plus `platform_school_provisioning_requests` have **zero** `authenticated`
  grants.
* Worker-internal tables (`worker_leases`, `storage_cleanup_runs`, `storage_cleanup_cursors`,
  `sms_monthly_usage`, `school_plan_usage`, `settlement_verifications`, `platform_admins`,
  `auth_login_attempts`, `auto_invoice_runs`) have **no** `authenticated` `SELECT`/`INSERT`.
* New this cycle: `school_staff_invite_codes` has RLS **enabled and forced**, a primary key on
  `school_id`, a unique constraint on `code`, and **no grant of any kind** to `public`/`anon`/
  `authenticated` — it is reachable only through two `SECURITY DEFINER` helpers.

---

## 3. Action / DAL authorization matrix (step 3)

**Tenant identifier provenance.** Exactly one server action reads a client-supplied `school_id`:
`src/app/actions/session.ts:28` (`switchSchool`). It is a *hint*: the value is validated against
`ctx.schools` (derived from `my_schools()`), then re-validated at `src/lib/context.ts:69` where the
cookie is turned into a context. A forged cookie cannot select a school the user is not a member of.

**IDOR hunts (all negative):**

| Surface | Vector attempted | Result |
| --- | --- | --- |
| `/api/files/[id]` | Substitute another school's file id | `src/dal/files.ts:123` scopes `school_id = ctx.schoolId and id = $2 and deletion_status='active'` **and** `isKeyForSchool()`; 404/`42501`. |
| `/api/export/[kind]` | Pass another school's id | School comes from `ctx.school.schoolId` only; `EXPORTS` allowlist + `reports.export` + per-export permission. |
| `/api/payments/platform/checkout` | Put School B's `school_id` in the body | Fail-closed: `is_platform_admin()` **or** active membership + `settings.manage` + active school, then the invoice must be `status='issued'` **and** `invoice.school_id === school_id`; provider config is read only *after* authorization (`route.ts:44-96`). |
| `/pay/[token]`, `/api/payments/status/[token]` | Guess/enumerate another family's token | Token is a v4 UUID rendered as 32 hex chars — **122 bits** (`create_platform_checkout` and `create_gateway_order` both use `replace(gen_random_uuid()::text,'-','')`), validated by `TOKEN_PATTERN = /^[0-9a-f]{32}$/` (`src/dal/payments.ts:121`). Response masks the student surname via `left(last_name,1)`. |
| `/settings` invite code | Read the capability as a parent | **This was S1-024 — see §7.** |

**New this cycle — the settings page was the only consumer of the capability.**
`grep -rn "invite_code" src/` returned exactly one reader, `src/app/(app)/settings/page.tsx:23`, now
rewritten to call `public.my_school_invite_code($1)`.

---

## 4. `SECURITY DEFINER` and RPC audit (step 4)

All **102** `authenticated`-executable `SECURITY DEFINER` functions were attacked from School A's
owner with School B's *real* identifiers (`.cache/def-attack.mjs`). Result after this cycle:

```
42501 x70, P0002 x4, 22023 x5, 28000 x2, 55000 x2, RETURNED x19 (all benign, self-scoped)
0 escapes
```

Spot-audits performed this cycle with the actual function bodies:

| Function | `search_path` | Scoping | Verdict |
| --- | --- | --- | --- |
| `handle_new_user()` | `''` | trigger on `auth.users`; writes only `profiles` for `new.id` | safe; no metadata-trusting privilege grant (platform authority comes solely from `platform_admins`, and `is_platform_admin()` is a definer function, so `platform_admins` needs no policy) |
| `is_platform_admin()` | `''` | `exists (select 1 from platform_admins where user_id = auth.uid())` | safe |
| `release_file_upload(uuid)` | `''` | `user_id = auth.uid() and status='active'` | safe |
| `public_gateway_order(text)` | `''` | `where o.public_token = p_token`, surname masked | safe |
| `create_platform_checkout(uuid,uuid,text)` | `''` | admin **or** `has_permission(school,'settings.manage')` | safe |
| `platform_order_config(text)` | `''` | admin **or** `settings.manage` | safe |
| `my_school_invite_code(uuid)` *(new)* | `''` | `has_permission(p_school,'settings.manage')` else `42501` | safe; verified refused for parent, accountant and outsider |
| `rotate_school_invite_code(uuid)` *(new)* | `''` | `has_permission(p_school,'settings.manage')`; writes `audit_logs` | safe; verified refused for parent, accountant and outsider |

**Subscription / usage isolation (new probe, `.cache/sub-iso.mjs`).** From School A:

```
my_plan(B)  usage_counts(B)  check_school_subscription(B)  school_access_state(B)      -> 42501
assert_student_limit(B)  assert_sms_limit(B)                                          -> 42501 (no EXECUTE grant)
school_subscriptions rows for B visible to A = 0 ; school_plan_usage / sms_monthly_usage -> 42501
platform_set_school_plan(A,…) / platform_transition_school(A,…)                        -> 42501 "Platform administrator access required"
A's own subscription after all attempts: {"plan_key":"trial","status":"active"}  (unchanged)
```

The R4 fix (a tenant cannot advance its own billing state) still holds.

---

## 5. Multi-role and worker isolation (step 5)

* `pg_auth_members` after full migration: `shuledesk_app_test` → `authenticated`,
  `maintenance_service`, `settlement_service`, `sms_service`, all with `set_option = true` and
  `inherit_option = false`. `better_auth_runtime` has **no** memberships. `service_role` has **no**
  login and **no** members.
* **Honest `SET ROLE` test** (`.cache/role-honest.mjs`) — connected *as* `shuledesk_app_test` and *as*
  `better_auth_runtime`, every attempt to `SET ROLE` to `maintenance_service`, `settlement_service`,
  `sms_service`, `better_auth_runtime`, `service_role`, `postgres`, `authenticated`, `anon` failed
  with **`25P01`** (`must be able to SET ROLE …`). No worker role is `SUPERUSER` or `BYPASSRLS`.
  *Method note: an earlier cycle's "ESCALATION" results were an artefact of testing through a
    superuser connection, which can `SET ROLE` into anything. They are withdrawn.*
* **No worker role can call a platform function**: for the 21 functions that reference
  `platform_admins` or `public.schools`, `has_function_privilege()` is `false` for all four worker
  roles.
* Two-school user: a **suspended** membership in School B yields `member=false`, `create=false`,
  `view=false`, `roles=[]`; `my_schools()` reports B as `suspended`; no permission bleed into A.

---

## 6. Cross-tenant read sweep

77 readable tenant objects probed with A-owner / B-owner / B-parent identities, then 29 sensitive
tables populated with real School B rows (`.cache/xt-read.mjs`, `.cache/xt-read2.mjs`). **School A's
owner saw 0 rows of School B in every case**, while B's own parent-cum-guardian correctly saw their
own child's `students`, `guardians`, `student_guardians`, `student_enrollments`,
`attendance_records`, `invoices`, `payments`, `support_tickets`, `ticket_replies`, `announcements`
and `timetable_slots`. `audit_logs` (142 rows) stayed staff-only.

**Honest limitation:** `uploaded_files`, `student_documents` and `upload_reservations` could not be
populated with synthetic rows because their `CHECK` constraints reject them; their isolation is proven
by policy/grant inspection plus the DAL review in §3, **not** by a populated-row probe. For the 48
tables left without School B rows, the proof is likewise policy + grant based.

---

## 7. Findings, vectors, and the negative tests that pin them

### S1-024 (High) — every member could read the staff-join capability, and it could never be rotated

`public.schools` was protected by a single row-level policy:

```sql
schools_select_member  SELECT  using (public.is_school_member(id))
```

RLS is row-level; it cannot hide a column. The table carried `invite_code`, and that code is the
**entire** credential of `request_staff_registration(p_invite_code, …)`.

Reproduced as a **permission-free `parent`** member (`.cache/invite-leak.mjs`):

```sql
-- as the parent of School B, whose only permission set is empty:
select invite_code from public.schools where id = '<B>';
--> 1 row | 71D0670BDB0D
```

Attack vectors:

1. **Guardian → staff.** Any parent account on the school (including one whose guardian link was later
   revoked, since memberships outlive link revocation) reads the code and files a staff request.
2. **Expelled/suspended ex-employee** — same channel, so "remove their access" did not actually remove
   their ability to request it back.
3. **Irrevocable leak.** There was no rotation function and no rotation UI: `grep` for rotation found
   only `pg_rotate_logfile`. A code leaked once stayed valid for the life of the school.

The product's own copy was contradicted by the database:
`src/app/(app)/settings/page.tsx:39` — *"Share this code only with staff who should request access."*

**Fix** (`20261203000043_staff_invite_capability_scope.sql`):

* The capability moves to `public.school_staff_invite_codes` (`school_id` PK, unique `code`), RLS
  **enabled + forced**, and **no grant to `public`/`anon`/`authenticated`**.
* The column is dropped from `public.schools`, so the `schools` table-level `SELECT` privileges the DAL
  and the static RLS gate depend on are unchanged — no application query loses its grant.
* `my_school_invite_code(uuid)` returns the code only with `settings.manage`;
  `rotate_school_invite_code(uuid)` reissues it and writes `audit_logs` (`school.invite_code.rotated`).
* An `AFTER INSERT` trigger on `public.schools` mints a code for **every** creation path
  (`platform_create_school`, `register_school`, any future one), so no RPC has to remember to.
* **Upgrade path proven, not assumed** (`.cache/r8-backfill.mjs`): with 48 schools carrying a legacy
  `invite_code` column and an empty capability table, the migration's backfill carried **48/48 codes
  across unchanged** (0 changed or lost, 0 schools left without a code). Staff holding a code before
  the upgrade keep working afterwards.

### S1-025 (High) — an invite code could reserve a school-administrator role

`request_staff_registration()` accepted any role in
`('headmaster','school_admin','academic_officer','teacher','accountant','receptionist')` after checking
only the code. Reproduced end to end (`.cache/invite-escalate.mjs`) with a user who had **no**
relationship to the school:

```
1. request_staff_registration(<code>, 'Mallory Intruder', …, 'headmaster')  -> 933472f6-…  (pending)
2. owner reviews the familiar-looking request and approves it
3. membership created: {"status":"active","key":"headmaster"}
4. permissions now held:
   academics.manage academics.view announcements.manage attendance.correct attendance.record
   attendance.view audit.view documents.manage documents.view finance.approve_refund finance.view
   guardians.manage members.manage messages.send reports.export reports.view results.approve
   staff.manage staff.view students.archive students.create students.update students.view
```

That is 23 permissions, including `members.manage`, `staff.manage`, `finance.approve_refund`,
`results.approve` and `students.archive` — the whole administrative surface of the school, obtained by
one person who held a code that every parent could read (S1-024).

**Fix:** the function now refuses `headmaster` and `school_admin` with
`42501 A school administrator role must be granted by an existing administrator`. Administrative roles
are granted through `add_school_member()`, which requires the caller to hold `members.manage` and is
audited. Routine roles (`teacher`, `accountant`, `receptionist`, `academic_officer`) remain
self-requestable and still require review.

### Negative tests (`tests/db/section1-cycle-r8.test.mjs`, 9 tests)

| Test | Pins |
| --- | --- |
| the capability table is unreadable to every authenticated caller | parent/accountant/owner/outsider all `42501` on the table; the dropped column is `42703` |
| an accountant cannot obtain it through the helper either | `my_school_invite_code` is `settings.manage`-only |
| settings.manage holders still get the code through the scoped helper | positive path: owner receives a 12-char code |
| ordinary school columns remain readable to members | positive path: the column-scoped move did not break school display; each member still sees only their own school |
| an outsider cannot read the code at all | capability is not an unauthenticated or cross-tenant read |
| headmaster and school_admin cannot be requested with a bare invite code | S1-025, both roles, `42501`, and **no request row is created** |
| routine staff roles are still self-requestable and still need approval | positive path: `teacher` request is `pending` and grants zero permissions until reviewed |
| rotation invalidates the old code, and old code cannot reserve an admin role | old code → `P0002`; new code still works for `teacher` |
| only settings.manage holders can rotate, and rotation is audited | parent/accountant/outsider → `42501`; `audit_logs` row exists |

Pre-fix, 5 of these failed (verified before the migration was applied).

### UI change (so this is not a fix that cannot be used)

`src/app/(app)/settings/page.tsx` now reads the code via `my_school_invite_code()` and offers a
`Rotate` `ActionDialog` backed by `rotateInviteCodeAction()` in `src/app/(app)/settings/actions.ts`
(`requireSchool("settings.manage")` + `revalidatePath("/settings")`).

---

## 8. Gates re-run after this cycle

| Gate | Result |
| --- | --- |
| `tests/db/section1-cycle-r8.test.mjs` | **9 / 9** (5 failing before the fix) |
| `npm run test:db` | **291 / 291**, 0 skipped (282 before this cycle) |
| `tests/db/section1-acceptance.test.mjs` | included above, 20 / 20 |
| `npm run test:migrations` | PASS — 39 base + **48** upgrade, idempotent re-run |
| `npm run test:migrations:populated` | PASS — 2 scenarios, 13 row classes, 8 invariants |
| `npm run check:rls` / `npm run audit:rls` | PASS / PASS — *"No application table operation depends on bypassing RLS for role authenticated"* |
| `npm test` (unit) | **243 / 243** |
| `npm run test:auth` | **13 / 13** |
| `npm run test:storage` | **9 / 9** |
| `typecheck` / `lint` / `build` | clean / clean / PASS (48/48 pages) |

Environment note (reproducible): `test:auth` requires `APP_URL=https://example.invalid` (the hardcoded
test origin) or it returns `403 INVALID_ORIGIN`; `test:storage` requires `DB_APP_ROLE=authenticated`
and `AUTH_DATABASE_URL`; `test:db` requires `RUNTIME_DATABASE_URL` pointing at the *app* login
(`shuledesk_app_test`) — pointing it at `better_auth_runtime` fails 8 runtime-role contract tests. All
three suites pass together with the `/tmp/cienv.sh` shape recorded in the run log.

**A rejected first attempt, recorded honestly:** the first version of the fix used column-level
privileges (`revoke select on schools; grant select (id,name,…) on schools`). It worked functionally,
but `npm run audit:rls` correctly failed it — the gate requires *table-level* `SELECT` for any table the
application reads, and four DAL queries (`src/dal/admin.ts:12`, `src/dal/finance.ts:167`,
`src/dal/platform-unmatched.ts:5`, `src/dal/support.ts:69`) read `public.schools`. Rather than weaken
the gate, the capability was moved to its own table. The gate is unchanged.

---

## 9. What this cycle does **not** claim

* Section 1 is **NOT CLOSED**. The consecutive-clean-cycle count is still **0**: R6 found a Critical
  defect, R7 two High and one Medium, R8 two High. A clean cycle has still never been observed.
* The Neon runtime row remains **NOT MET** — no Neon endpoint or runtime login exists in this
  environment and `verify:neon-runtime` fails closed.
* The populated-row read proof does not cover `uploaded_files`, `student_documents`,
  `upload_reservations` (CHECK constraints rejected the fixtures) nor the 48 tables left without
  School B rows; those rest on policy/grant inspection.
* Browser E2E remains unverified in this environment.
* **Still-open audit lead (not fixed, not claimed clean):** `src/lib/context.ts:83` derives
  `ctx.isParent` from `guardians.email = profiles.email` rather than from `student_guardians`
  membership. A person who shares an email with a guardian row inherits the parent UI surface. The
  database policies do not consult `isParent`, so this is a UI/authorization-shape issue rather than a
  data leak — but it is the next thing to attack.
* Not re-fixed, still standing from R7: `notify_announcement()` has no per-call rate limit, and
  `run_reminder_generation()` ignores the `quiet_from`/`quiet_until` columns.
