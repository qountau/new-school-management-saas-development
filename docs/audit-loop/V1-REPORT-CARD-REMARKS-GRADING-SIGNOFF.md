# Report card, remarks and grading scales — sign-off

**Status: COMPLETE and SECURE.** Signed off against the gates named below, on the head this
document was committed with. Nothing here is inferred from a neighbouring feature: every "pass"
is a command that was run, and every "secure" is a boundary that was measured in both directions.

## What is being signed off

| surface | where it lives | what it must not do |
| --- | --- | --- |
| Report card | `src/dal/report-cards.ts`, `db/migrations/20261206000001_report_card_boundary.sql` | show a pupil's marks to anyone without a claim on that pupil |
| Teacher remarks (V2) | `src/dal/grading.ts`, `db/migrations/20261207000001_grading_scales_and_remarks.sql` | accept a remark from a caller who does not teach the pupil, or let a remark be edited by someone other than its author |
| Grading scales | same migration, `src/app/(app)/settings/academics/grading/` | let a percentage earn a band it has not reached |
| Signature integrity | `db/migrations/20261208000001_signature_integrity.sql` | accept an authorship column from the caller |

## The gates

| gate | result | command |
| --- | --- | --- |
| Report card boundary | **19 / 19** | `npx tsx --import ./tests/db/reset-fixtures.mjs --test tests/db/report-card-boundary.test.mjs` |
| Grading scales and remarks | **50 / 50** | `... --test tests/db/grading-and-remarks.test.mjs` |
| Ranking is class-scoped | **10 / 10** | `... --test tests/db/section6-cycle9-report-card-ranking.test.mjs` |
| Grading scale arithmetic | **10 / 10** | `npx tsx --test tests/unit/grading-scale.test.mjs` |
| Signature sabotage | **14 / 14 caught** | `node --import tsx tests/sabotage/signature-guard.sabotage.mjs` |
| Grading/remark sabotage | **8 / 8 caught** | `node --import tsx tests/sabotage/grading-remarks.sabotage.mjs` |
| Browser acceptance | **31 / 31** | CI run `48164658930` (includes the report-card journey) |
| Full suites | unit 527, db 936, auth 36, storage 26 | CI run `48164658930` |

A sabotage harness is the load-bearing evidence here. Each one reintroduces the original defect —
the caller-supplied signature, the remark accepted from a non-teacher, the off-by-one scale band —
and requires the suite to go red. A guard that only ever passes has not been shown to guard
anything.

## The boundaries, measured rather than described

**Two doors, chosen by roles, never by fallback.** `fetchReport()` sends a caller with the
school-wide remit through `report_card()`, and a caller who is only a teacher through
`report_card_for_teacher()`. The teacher door requires `teaches_student()`: active membership,
role `teacher`, and a `teacher_assignment` matching the pupil's enrolment **in the same academic
year and the same stream**. `can_read_report_card()` deliberately refuses teachers. Falling back
from one door to the other was rejected on purpose — a fallback lets a wrong-role call succeed by
accident.

**The button asks what the click will ask.** `canOpenReportCard()` uses the same branch order as
`fetchReport()`. This was a real defect, found in browser acceptance: a caller who both taught and
held a school-wide grant was asked the teacher question, so the button vanished for a pupil whose
card they could open.

**Authorship is forced, not accepted.** 29 columns across 29 tables carry
`enforce_signature_integrity(column, kind)`: on insert a named author is allowed, a null one
becomes `auth.uid()`; `updated_by` may only ever be the caller; and for immutable columns both are
refused. The previous behaviour — trusting an argument named `p_created_by` — is the defect the
sweep found, and it is now not expressible.

**A percentage earns the band with the highest lower bound it has reached.** Not the band it is
nearest to. That distinction is what the eight grading-sabotage cases attack.

## What this signature does NOT claim

1. **It is not a claim about pupil visibility in general.** See `S4-06` below: the accountant half
   of the owner's decision is still open, and it is open in a related surface.
2. **Remarks are scoped by the same teacher predicate as the card**, so any future widening of
   "who teaches this pupil" widens both. They are deliberately one predicate, not two.
3. **No live-provider or load behaviour is covered.** SMS/email delivery, storage-provider failure
   and multi-region latency are outside this sign-off.
4. **A single-session audit.** These are not concurrency proofs. Where a race matters (two tabs
   saving one remark) the upsert makes the second save an update; that is tested, and it is the
   only race this surface has a test for.

## S4-06 — the owner's decision, recorded verbatim in effect

> Staff-wide pupil visibility is not the intended model. A headmaster and admin may see all
> students; **a teacher only the students assigned to their classes**; **a bursar/accountant only
> the students with financial records**; and a bursar who also teaches sees only their assigned
> classes.

| half | state | evidence |
| --- | --- | --- |
| teacher → assigned classes only | **built and passing** | `db/migrations/20261203000095_teacher_sees_only_their_students.sql`, `visible_student_scope()` in `20261203000137`, `section6-cycle11-visibility-policy-cost.test.mjs` 9/9, `section4-cycle2-export-scope.test.mjs` |
| a leader who also teaches keeps the school-wide view | **built and passing** | `S6C11-5` |
| a teacher's export is scoped identically to the page | **built and passing** | `C2-8` compares the helper with the policy row by row |
| **accountant → pupils with financial records only** | **NOT BUILT** | MEASURED on a disposable database: a bursar in a school of one pupil, that pupil having no invoice, no fee record and no guardian, **reads that pupil**. The scope function only narrows a `teaching_only` membership; every other holder of `students.view` keeps `all_students = true`. |

**Recommendation, deliberately not implemented here.** Restricting the bursar is a change to
`visible_student_scope()`, which is the tenant boundary for pupil reads: finance pages, invoices,
the export helper and every report go through it. A hurried version of that change is how a school
loses access to its own invoices on its first morning. It should land as its own change, with its
own measured before/after, its own sabotage case ("a bursar reads a pupil with no financial
record" must go red), and its own cycle of the sibling-route sweep — the same treatment the teacher
half got. The teacher half is the template.
