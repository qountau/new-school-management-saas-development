# V2 — Grading scales and teacher remarks: build, gate, and sabotage ledger

**Branch:** `arena/d5b46d4e-new-school-management-saas-dev`
**Commits:** `6c4d000` (feature) · `38ae6e5` (hardening + sabotage)
**Date:** 2026-12-08
**Scope:** the brief's feature — a highly secure grading scale under Academics → Settings,
teacher remarks, both integrated into the report card — then the full CI gate, then a
sabotage run against every security guard the feature added.

---

## 0. Verdict

The feature is **built, green and sabotage-clean**. The gate passes in full. The sabotage
run caught **8 of 8 guards**, and in doing so found **two product defects that the green
suite did not** (a forgeable remark signature and an owner role missing two permissions),
plus **two tests of my own that asserted nothing**. Those four are the substance of this
document; the rest is bookkeeping.

| Gate step | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| `eslint .` | clean |
| `npm test` (unit) | **523 / 523** |
| `npm run test:db` | **936 / 936** |
| `npm run test:migrations` | 39 prerequisite/base + 126 upgrade, canonical contract, idempotent re-run |
| `npm run test:migrations:populated` | 2 scenarios, 13 row classes preserved, 8 post-upgrade invariants |
| `npm run test:auth` | **36 / 36** |
| `npm run test:storage` | **26 / 26** |
| `npm run check:rls` | passed — restricted role, tenant visibility, write-policy coverage, privileged functions |
| `npm run audit:rls` | no application table operation depends on bypassing RLS |
| `npm run build` | compiled, 52/52 static pages |
| sabotage harness | **8 / 8 guards caught, 0 survivors** |

---

## 1. What was built

### The scale

`school_grading_scales` holds one row per band per school, with a GiST exclusion
constraint over `(school_id, numrange(min_percentage, max_percentage, '[]'))` so that two
bands in one school can never share a percentage — not even a shared endpoint.

The lookup (`grade_for_percentage()`, mirrored in `src/lib/grading.ts`) resolves by **the
highest lower bound reached**, not by `between min and max`. That decision is the whole
design:

- *the problem it fixes:* bands written as 0–69 / 70–79 / 80–100 are what every school
  actually types, and on closed intervals 69.5 belongs to no band. The measured result was
  a printed report card with a blank grade for a mark the school had entered.
- *why not "reject the gap":* rejecting it rejects every scale a human would type.
- *why not half-open bands:* tried and abandoned — decimals then fell outside the top band.
- 100 is always covered by the scale's top band, so a school that writes `A 80-99` does not
  leave the only pupil who scored 100 as the only one without a grade.

Saving is **replace-in-one-transaction** (delete, then insert), because editing bands one
at a time can pass through an overlapping state that never existed in anyone's intent. The
constraint sees only the final state. A failed save leaves the previous scale intact —
verified directly, not assumed (§4.3).

### The remark

One row per pupil per term (`school_id, student_id, academic_year_id, term_id`), saved as a
single upsert so two tabs cannot both insert. Write and read are **separate policies**:

- write: `results.manage_remarks` **and** (`teaches_student` or the school-wide results
  remit), and `created_by = auth.uid()`;
- read: the family, the pupil, the teaching teacher, or the office — **not** a write
  permission.

A trigger fixes `created_by` and pins `updated_by` to the caller (§3.2). There is no DELETE
policy and no DELETE grant: a signed statement about a child is corrected, not erased.

### The report card

`report_card_internal()` — the single body both doors call — now returns, per subject line
and in the overall footer, the letter its percentage earns, plus `remark {text, author,
updated_at}`, `period {year, term}`, and `grade_scale {configured, bands[]}`. The Grade
column prints **only when the school has a scale**; an ungraded mark inside a configured
scale prints an em dash, because that is a real hole worth seeing. No scale is ever
auto-seeded: a scale the school did not choose must not print.

---

## 2. Defects found and fixed during verification

Every one of these was measured against the live database, not reasoned about.

### 2.1 Cross-tenant: a card for a stranger's pupil (High)

`report_card(p_school, p_student)` trusted its two ids to agree.
`can_read_report_card()` tests the caller's entitlement to *each id separately*:

```
can_read_report_card('<own school>', '<a pupil in another school>')  ->  true   [measured]
```

A headmaster could pass their own school with a stranger's pupil id and get a card back —
empty, but a card. Nothing leaked that they could already read; what it leaked was the
answer to "does this id exist elsewhere", where the contract is a refusal.

**Fix:** both doors now require the pupil to be in the named school before anything is
computed (`sql` §"The two doors, re-asserted"). The page maps the refusal to the same 404 it
already used for a foreign school.

### 2.2 The teacher door lost its permission check (High)

While being re-asserted in this same migration, `report_card_for_teacher()` had dropped
`has_permission(p_school, 'results.view')`, leaving only membership and the class
assignment. That would let a custom role holding neither `results.view` nor the results
remit read a pupil's card on the strength of a class assignment alone.

**Fix:** restored, with all three conditions asserted by test.

### 2.3 The pupil node vanished (Medium)

`report_card_internal()` built `student` from a LEFT JOIN onto the card year's enrolment.
A pupil whose enrolment sat in a **different** year produced no node at all, and the page
read `.name` of `null`: Next served a 200 carrying a client error digest for a card it had
every right to show.

**Fix:** identity is built from the pupil row (which must exist for the card to be readable
at all); the class is resolved separately. The type is now honestly nullable and the page
prints a dash rather than throwing.

### 2.4 A parent could not read their own child's remark (High)

The first SELECT policy was copied from the write policies and gated on
`results.manage_remarks` — a **write** permission. A parent matched none of it, so the one
person the remark is written for could not see it.

**Fix:** the read policy is audience-first; the write permission appears only in the arm
that grants the office school-wide read.

### 2.5 The signature could be forged on an edit (High — found by sabotage)

The INSERT policy pins `created_by = auth.uid()`, but the UPDATE policy did not pin
`updated_by`. A teacher entitled to the pupil could UPDATE the row and set `updated_by` to
the headmaster's id; the report card prints the author from `updated_by`, so it would say
the headmaster wrote it.

**Fix:** trigger `keep_report_remark_author()` — `created_by` is immutable and `updated_by`
must be the caller. This trigger *can* work where an earlier one could not, because it only
runs for rows the caller was already entitled to update.

### 2.6 Every owner was missing two permissions (Critical for provisioning)

`create_default_roles()` read:

```sql
from public.permissions p
join public.default_role_grants() g on g.permission_key = p.key
where t.key = 'school_owner' or g.role_key = t.key
```

The INNER JOIN filters *before* the owner arm is evaluated, so the owner received only the
permissions some staff template also holds. Measured: **all 3,846 `school_owner` roles held
32 of 34 permissions**, missing exactly `roles.manage` and
`finance.void_approved_expense` — the two no template grants. The owner could not create a
custom role: `roles_insert` demands `roles.manage`, and the owner answered false.

This is not the feature's bug, but the feature's migration is where it surfaced (the sabotage
harness), and it was **99 schools in this database and 100% of new ones**.

**Fix:** `left join`, so the owner takes every permission row, and an idempotent repair for
the owners of existing schools.

### 2.7 The retention purge could delete a child's remarks (Medium)

`student_has_references()` is the one list that decides whether an archived pupil may be
purged. The new table was not on it, so a term's worth of staff statements would be deleted
with the pupil and counted as nothing. Caught by the **existing** S5C10-1 structural test,
which scans every cascading reference to `students`.

**Fix:** remarks added to the reference list; tested both ways (a remark holds the record,
and the purge leaves the row).

---

## 3. The sabotage run

`tests/sabotage/grading-remarks.sabotage.mjs` — for each guard: break it, run the test that
is supposed to notice, restore from a captured snapshot, re-run the **whole suite**.

| # | Guard broken | Test that must notice | Result |
| --- | --- | --- | --- |
| 1 | `teaches_student()` → any member may write about any pupil | teacher cannot write for another class | **caught** |
| 2 | INSERT policy → `created_by = auth.uid()` only | a parent cannot insert a remark | **caught** |
| 3 | SELECT policy → back to the write permission | a parent can read their own child's remark | **caught** |
| 4 | exclusion constraint dropped | an overlapping band is refused | **caught** |
| 5 | school-consistency check removed from the door | a headmaster cannot open a foreign pupil's card | **caught** |
| 6 | period trigger dropped | a term from another year is refused | **caught** |
| 7 | author trigger → pass-through | a teacher cannot attribute a remark to a colleague | **caught** |
| 8 | `create_default_roles()` → INNER JOIN | a new owner holds every permission | **caught** |

**8/8 caught, 0 survivors.**

### 3.1 Two of my own tests asserted nothing

- **Attribution.** The test planted the forged row on a pupil the teacher does **not** teach,
  so the class predicate refused it and `created_by = auth.uid()` was never exercised. Sabotage
  case 7 removed that clause and the test still passed. Rewritten to attack the UPDATE path,
  where nothing else can refuse.
- **Owner permissions.** The test asserted on `cardinality(my_permissions())`. When
  provisioning failed outright that value is `0`, and the assertion failed — for the wrong
  reason, in the setup helper, with the case's own assertion never reached. It now asserts
  the provisioned **roles** first, then the grants.

### 3.2 The harness itself was wrong three times

Recorded because an instrument that over-reports is worse than no instrument:

1. **A mutation that tightened instead of weakened.** It *dropped* the INSERT policy to let a
   parent write — but with no INSERT policy at all, nobody may insert, so the guard looked
   enforced and the test "survived". Now each case proves its mutation took effect before the
   result is trusted.
2. **A restore that read instead of wrote.** `teaches_student`'s restore returned the live
   definition to the caller and applied nothing, so the sabotage stayed in place and the
   harness reported "still failing" for a guard it had restored. All restores now install a
   snapshot captured before the run.
3. **A restore that dropped a privilege.** Restoring `platform_create_school`'s body left the
   table privileges the case had dropped, so the function came back with a default ACL —
   executable by PUBLIC and therefore by `anon`. **Three unrelated structural tests caught it
   after the run** (R10-01, "no SECURITY DEFINER is executable by anon", "no SECURITY DEFINER
   carries a PUBLIC grant"). The restore now re-asserts the ACL, and the structural suite is
   re-run after the harness as a check on the harness.

---

## 4. Verification evidence

### 4.1 Rendered, not just typechecked

The pages were served by the running app and read back from the HTML:

- `/settings/academics/grading` — 3 bands loaded (A / B / C with descriptions), live preview
  `79.5 % → B`.
- `/students/[id]` — the remark card renders for a staff writer and states the period
  ("Written for E2E Term 1 of E2E 2026").
- `/students/[id]/report-card` — Grade column present, `C` on the subject line and in the
  footer:

  > Subject **Marks Percent Grade Position** · E2E Mathematics 68 out of 100 68 % **C** 1/2 ·
  > Overall 68 out of 100 68 % **C** 1/2

- After the fix, the cross-tenant id serves the **404 page** instead of an empty card.

### 4.2 The write path, end to end

At the database, through the real policies: a teacher saved a remark (one row), a headmaster
edited the same row (still one row, `created_by` unmoved, `updated_by` moved), and the card
then printed the text and the editor's name.

### 4.3 A failed save does not erase the scale

Seeded A/B/C, then ran the exact delete-then-insert sequence with an overlapping pair: the
constraint refused with `23P01` and the three original bands were still there afterwards.

---

## 5. What is *not* claimed

- **Browser E2E was not run.** Playwright browsers are not installed in this sandbox
  (unchanged from the FI-02 ledger). The new feature has no `tests/e2e` spec of its own; its
  coverage is the DB-level suite plus the manual render checks above.
- **Supabase-style origin restrictions** meant the form could not be posted through the dev
  server's own action endpoint from this sandbox (`Connection closed`), so the save path was
  exercised at the layer below the action (DAL SQL + policies), which is where the security
  decisions live. The action's own validation is covered by the unit tests on
  `validateScale()` and by the DB refusals it relies on.
- **No deploy, no merge.** Two commits on the working branch; nothing pushed.
