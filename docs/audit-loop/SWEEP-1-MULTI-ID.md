# Sweep 1 — the multi-ID flaw

**Question.** Every `SECURITY DEFINER` function that takes more than one identifier is a place
where a caller could hand over a valid ID for their own school and a valid ID belonging to
another school. Can that combination be used to read, change, or learn anything about the other
tenant? `report_card()` was the original instance of exactly this.

**Answer, measured:** of the 72 definer functions taking two or more `uuid` arguments, 58 are
reachable by the `authenticated` role. All 58 were probed (67 mismatched calls) with two complete
tenants built from scratch inside the run. **No leak, no cross-tenant write, no information gain
was found in any of them.** `report_card()` remains the only known instance, and it is fixed.

This document records how that number was produced, because a zero from a blind instrument is
worth nothing. Three separate versions of the instrument reported "clean" while being unable to
see the flaw it exists to detect. Each correction is recorded below with what it was blind to.

---

## 1. What the instrument does

`tests/audit/sweep-1-multi-id.mjs`

1. Creates two complete schools (A and B) through the real application surface
   (`platform_create_school`), then fills each with a year, term, class, subject, pupil,
   enrolment, fee structure, invoice, payment, exam, marks, attendance, guardian, support ticket,
   uploaded file and staff membership.
2. Calls each app-reachable multi-ID definer **as an owner of tenant A**, with A's `school_id`
   and tenant B's entity ID at each mismatched position.
3. Judges every call on three things:
   - **leak** — did B's identifiers come back in the answer;
   - **write** — did either tenant's fingerprint change;
   - **gain** — did the answer differ from what the same call returns for an ID that exists
     nowhere.
4. Runs every probe inside its own `savepoint`, rolled back afterwards, so no probe can change
   the world the next one measures. The whole sweep runs inside one outer transaction that is
   rolled back at the end: it leaves no rows behind.

Everything runs against the live database. Nothing here is inferred from reading SQL.

## 2. Controls: the pre-condition for believing a refusal

A function that refuses everything proves nothing. Before probing a function, the harness makes
the **legitimate** call (all IDs from A) and requires it to succeed.

Building those controls exposed ten fixture defects, each a real constraint I had guessed wrong:
an invoice with payment history cannot be voided; an installment plan cannot be cancelled once
payments are allocated; `record_payment` requires an idempotency key; a backdated payment
requires a reason; a guardian invitation needs a 64-character token hash and a real `created_by`;
`link_portal_account` needs a *claimed* invitation; `correct_attendance` needs an enrolment whose
`enrolled_on` precedes the register's date; the pay-slip-style "already absent" no-op is refused;
`change_member_role` needs a non-owner membership; `report_card_for_teacher` needs a caller who
actually teaches the pupil.

Two of these taught the harness something about itself:

- **A control that raises is not a working control.** The first version accepted any answer as a
  control success. When `report_card` was later sabotaged into raising `P0002`, the harness called
  that a fine control and then measured "refusals" against a function that had never worked. A
  control now succeeds only if it returns, or refuses with an authorisation error (`42501`).
  "Not found" or "invalid" means the fixture is still wrong.
- **A control that changes state is not a failure.** `refund_payment` and `set_exam_status` exist
  to change things. The savepoint reverts them; what matters is that they ran.

## 3. Proving the instrument can see the flaw

`tests/audit/sweep-1-sabotage.mjs` mutates the live database to reintroduce flaws, asserts the
mutation is actually deployed, requires the sweep to **fail** on it, then restores the function
body byte for byte and requires the sweep to pass again.

**Result: 4 of 4 caught, with the evidence named.**

| Sabotage | What the sweep reported |
| --- | --- |
| `void_invoice`: both `school_id = p_school` predicates removed | `changed tenant B's state on a mismatched call` |
| `report_card`: tenant predicate on the pupil lookup removed (the original bug) | `answered {"period":…,"remark":…} for tenant B's id; a nonexistent id gets raise:42501` |
| `report_card_for_teacher`: label guard *and* `teaches_student` guard removed | same shape — B's report card answered |
| `can_view_invoice`: tenant predicate removed from the invoice lookup | `answered neutral:true for tenant B's id; a nonexistent id gets neutral:false` |

Run: `node --import tsx tests/audit/sweep-1-sabotage.mjs`

### The four corrections this forced

**(a) "Any non-null answer is a defect" was a false oracle.** It flagged
`cancel_installment_plan` (`0` rows), `request_file_deletion` (`null`), `finish_file_deletion`
(`false`) and `preview_student_fees` (`{"lines":[]}`) — all correctly scoped, all merely quiet.
Replaced with: B's identifiers in the payload, or a fingerprint change.

**(b) Fingerprinting one tenant is half an oracle.** A cross-tenant write into B leaves A
untouched. Now both tenants are fingerprinted, and a finding says *which* one moved.

**(c) No baseline meant "failed to find the row" counted as security.** The sharpest case:
`can_view_invoice` answering `true` for A's invoice and `false` for B's is secure; answering
`true` for both is a hole. Both answers contain no identifier, so an ID-sniffing oracle is blind
to it by construction. The harness now first calls each function with a sentinel ID that exists
nowhere, and treats **any different answer for a foreign ID** as information gained. Sabotage
case 4 exists specifically to keep this honest.

**(d) Defence in depth made two sabotages honest negatives.** Removing `void_invoice`'s
`select … for update` predicate alone was caught by the scoped `UPDATE` — the function still could
not cross the boundary, and the green result was correct. Likewise `report_card_for_teacher` lost
only its label guard while `teaches_student()` still refused. So those two cases now remove *all*
of the guards on a path, and a separate positive control shows that one function with every guard
removed is reported as a cross-tenant write. **A sabotage that does not open a hole proves
nothing about the detector.**

**(e) A crash is not a caught sabotage.** My own harness had four defects (`kase.kind` read from
the wrong object, `??` on an `undefined` from `find`, a global failure counter that aborted every
later case, and an anchor string that matched nothing). Each was in the test, not the code under
test — recorded here because otherwise "4/4 caught" would be resting on a script that crashed
three times on the way there.

## 4. What is measured, and what is not

Measured:

- 58 app-reachable multi-ID definers, 67 mismatched calls, two live tenants, 0 leaks, 0
  cross-tenant writes, 0 information gains.
- 4 sabotages of the instrument, 4 caught, database restored byte for byte
  (`npm run test:db`: 936 tests pass; `npm run check:rls` and `npm run audit:rls` pass after the
  sweeps).
- 14 multi-ID definers are **not** app-reachable (`maintenance_service` / `service_role` /
  platform only) and were deliberately not probed through the app's door; their exposure is
  covered by the privilege audit instead.

Not measured:

- Argument values beyond the ones in the fixture table. A function is proven for the shapes it
  was called with, not for every reachable state (e.g. an invoice in a different status).
- Non-`uuid` arguments. `p_*` text arguments (emails, reasons, statuses) were not fuzzed.
- Concurrency. Two callers racing a multi-ID call is not covered by a single-session probe.
- `security invoker` functions and plain RLS policies: out of scope for this sweep, covered by
  `npm run check:rls` / `audit:rls`.

## 5. Standing fix pattern

The guard that makes a function safe, and the shape to look for in any future function:

```sql
select … from public.<entity>
 where school_id = p_school and id = p_entity;   -- in the PREDICATE
```

`report_card()` did `where id = p_student` and checked later. The predicate, not a subsequent
assertion, is what makes a mismatched pair unreachable.
