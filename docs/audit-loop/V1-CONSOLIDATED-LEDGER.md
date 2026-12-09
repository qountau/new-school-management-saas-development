# V1 — consolidated audit ledger

> ## STATUS: LAUNCHED / CLOSED
>
> **V1 closed on 2026-12-08.** `master` @ merge commit **`0fa953d`** (PR **#68**,
> `S4-06` bursar scoping). Branch CI run `48183026585` and post-merge `master` CI run
> `48185216099` are green on all six jobs. The audit programme below is finished; the project
> moves to **Operations and Customer Success**, which is why this ledger is closed rather than
> extended. See **§8. Close-out** for the state being handed over, and
> [`ONBOARDING_CHECKLIST.md`](../operations/ONBOARDING_CHECKLIST.md) for the operational handover.
>
> What "closed" claims is narrow and deliberate: every finding below was proved and re-run, and
> the gates in §4 pass. It does **not** claim that every state is proven — §5 still lists what is
> unproven, and it is still true. A closed ledger is not a clean ledger.

This is the closing ledger for the V1 project. It is written so that a reader can tell **what was
measured, on what, and what remains unproven** — not so that it reads green.

Generated from the recorded JSON ledgers in this directory, not from memory:

| source | records |
| --- | --- |
| `section2-deep-findings.json` | 4 findings |
| `section3-ledger.json` (surfaces, all covered) | 14 surfaces |
| `section4-findings.json` | 23 |
| `section5-findings.json` | 21 |
| `section5-deep-findings.json` | 5 |
| `section6-findings.json` | 41 |
| `final-integration-findings.json` | 2 |
| **total** | **110 records** |

By severity: **12 High · 42 Medium · 17 Low · 25 Info** (14 of the records are surfaces or
checks rather than findings, and 2 are refutations — see §1).

The first version of this table counted `records` as if it were `findings` and under-counted by
nine. The numbers here are produced by reading the JSON, and are reproducible with:

```
node -e "const p=d=>Array.isArray(d)?d:(d.findings??d.records??[]);
for (const f of require('fs').readdirSync('docs/audit-loop').filter(f=>f.endsWith('findings.json')))
  console.log(f, p(require('./docs/audit-loop/'+f)).length)"
```

## 1. How the audits worked

Every finding in this ledger is one of three things, and the difference matters:

- **Proved** — reproduced against the live database or the running app first, fixed second, then
  re-run. The reproduction is named in the record.
- **Refuted** — looked like a defect, was measured not to be, and is kept because the reasoning
  is the reason the next audit can skip it (2 records, `C2-03`, `C7-01`).
- **Recorded without a finding** — a check that ran and found nothing worth changing. They are
  kept so the coverage is visible rather than implied.

One further state exists and is not a pass: **documented-latent** (`FI-02`). `S4-06` is no longer
one of them — both halves are built and passing (see §5.6).

Each round also carried a **sabotage test**: break the fix on purpose and require the test to go
red. 15 of the Section 6 records name an explicit sabotage; the three sweeps below carry their
own sabotage harnesses.

## 2. The three closing sweeps

The final loop asked three questions that the earlier rounds had not answered systematically.
Each has a harness, a sabotage test, and a written result.

### Sweep 1 — the multi-ID flaw → [`SWEEP-1-MULTI-ID.md`](./SWEEP-1-MULTI-ID.md)

**Question:** can a caller pass their own school's ID and another school's entity ID to bypass
tenant isolation? (`report_card()` was the original instance.)

**Measured:** 72 `SECURITY DEFINER` functions take two or more uuid arguments; 58 are
app-executable. All 58 were called with every mismatched position — **67 probes, two live
tenants** — and judged on three grounds: B's identifiers in the payload, a fingerprint change in
either tenant, or an answer that differs from the one a nonexistent ID gets.

**Result:** no leak, no cross-tenant write, no information gain. `report_card()` remains the only
known instance, and it is fixed.

**What made this believable:** the instrument reported "clean" three times while being unable to
see the flaw. It was corrected until four reintroduced defects were caught, each with the
evidence named.

### Sweep 2 — the forged signature → [`SWEEP-2-FORGED-SIGNATURES.md`](./SWEEP-2-FORGED-SIGNATURES.md)

**Question:** can a user write someone else's ID into `created_by` / `updated_by`?

**Measured:** **yes.** A `school_admin` could insert a `students` row and an `admissions` row
signed by the school **owner**, and the row read back as the owner's. The permission check asks
"may you write this row", never "may you sign it".

**Fix:** `db/migrations/20261208000001_signature_integrity.sql` — one trigger on 29 authorship
columns. An omitted author is recorded from the session; naming a colleague at INSERT is
attribution (allowing it is deliberate, and the stricter first version broke 16 tests); an UPDATE
can never re-sign a row.

**Believability:** 14 sabotage assertions proving both that the forgery is refused **and** that
honest writes still work, with defence layers removed one at a time to show which one acts.

### Sweep 3 — the grading edge case → [`SWEEP-3-GRADING-EDGES.md`](./SWEEP-3-GRADING-EDGES.md)

**Question:** do 69.5%, 0% and 100% map to exactly one grade, and is overlap impossible?

**Measured:** 401 points across 0…100 on a published-shaped scale — **401 graded, 401 agreeing**
between the settings-form resolver (TypeScript) and the report-card resolver (SQL). Five
overlapping shapes refused with `23P01` by the exclusion constraint.

**Result:** no product defect. The sweep's first failure was **my expectation**: I asserted 69.5%
earns B; the rule is "the highest lower bound *reached*", so it earns C. Recorded because
trusting it would have put a bug into working code.

## 3. The defects that mattered most

The twelve High records, and what each one actually was:

| id | the defect |
| --- | --- |
| S2-C2-02 | "dismissed" wrote off a provider-confirmed surplus with only `finance.record_payment` |
| S5-C1-01 | the r2-cleanup job kept its own auth and never enforced the 32-character secret floor — a 15-character secret ran a live delete sweep |
| S5-C1-02 | a slow storage provider outlived `maxDuration` mid-sweep, killing the job halfway |
| S5-C2-01 | `mark_lapsed_subscriptions_past_due` was called in the application role, where it is deliberately denied |
| S5-01 | two of the eight scheduled jobs could never do their work, and nothing said so |
| S5-08 | the database suites would happily run against Production — the harness had no target guard |
| C2-04 | a purge failure could cascade or abort the retention run halfway |
| C3-01 | a teacher could enter a mark for a class they do not teach |
| S6-13 | report-card positions compared a pupil with pupils in other classes, mishandled ties |
| S6-16 | RLS made the student list cost seconds at the growth-plan ceiling (7.6 s to count) |
| S6-20 | at the plan ceiling the finance page took 4–7 s: the money policies called a chain of helpers per row |
| S6-27 | a payment could commit into a month that was closed while it was in flight; nothing serialised it |

Two came from **measuring performance at the plan ceiling** rather than reading code, and one
from deliberately committing a payment into a closed month. Rounds that only read code would
have missed all three. Sweep 2's forged signature is severity Medium by the same scale — it is
recorded in `SWEEP-2-FORGED-SIGNATURES.md` rather than in this table, because it was found by the
closing sweep, not by a section round.

## 4. Where the project stands

| gate | result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run lint` | pass |
| `npm run build` | pass |
| `npm test` (unit) | **527 / 527** |
| `npm run test:db` | **954 / 954** |
| `npm run test:auth` | **36 / 36** |
| `npm run test:storage` | 26 / 26 |
| `npm run test:concurrency` | 3 / 3 |
| `npm run test:migrations` | 39 base + **128** upgrade, canonical contract, idempotent re-run |
| `npm run test:migrations:populated` | 2 scenarios, 13 row classes preserved, 8 invariants |
| `npm run check:rls` | pass |
| `npm run audit:rls` | pass |

**Re-measured at close, on one database, after the last migration (`20261209000001`).** The
numbers moved from the Sweep-3-era table above as the closing work landed: the DB suite from
936 to 954 (the 18 new bursar tests), unit unchanged at 527, and the upgrade set from 127 to 128.
CI run `48183026585` (branch) and `48185216099` (`master`, @`0fa953d`) confirm all six jobs on the
merged head, including 31/31 browser acceptance.

A note on how to run these, because it cost time at close: `DATABASE_URL` **and**
`RUNTIME_DATABASE_URL`/`AUTH_DATABASE_URL` must point at the **same** database, and that database
needs the Better Auth stack. Pointing `DATABASE_URL` at a fresh scratch database while the other
two still name the dev database makes the auth and export suites fail with
`AUTH_DATABASE_URL target validation failed: different_database` — a harness error that reads
exactly like a product regression. The 36/36 auth figure above is only reproducible that way.

One defect found while closing the CI loop is worth naming here because it was in the product and
not in a test: the pupil profile called `studentGuardians()` and `studentDocuments()` unguarded,
and those readers deny by throwing, so **every role without `guardians.manage`** (teacher,
receptionist, accountant) got a crash screen instead of the pupil's page. Fixed at the call sites
and pinned by `tests/unit/section7-student-page-guards.test.mjs`.

## 5. What is not proven

This ledger would be dishonest without this section.

1. **Coverage is per argument shape, not per state.** Sweep 1 proves 58 functions for the
   fixture values it used. An invoice in a different status, or a pupil in a different enrolment
   state, is not proven.
2. **Ten authorship columns could not be exercised** in Sweep 2 (permission refused, or a
   constraint error in the fixture). They are listed as `unproven` in that document, never as
   clean.
3. **No concurrency audit.** Every sweep runs in a single session inside one transaction. Two
   callers racing the same row, or the same money, is covered only where an explicit test exists
   (`test:concurrency`), not by the sweeps.
4. **CI is green on this head — but only after seven red runs, and the first five found real
   problems in the evidence rather than in the product.** Run `48163824399` passed all six jobs
   (Security, Quality, Database, Build, Browser acceptance 31/31, Required checks). What the
   red runs taught, all of it recorded in the commits:

   | what looked like a product failure | what it was |
   | --- | --- |
   | Security: credential scan | a fixture contained a literal Neon URL; built at run time now |
   | Database: C15-35 "the read helper committed its caller's transaction" | the test read a table it never seeded and blamed the helper; it seeds tagged rows now, sabotage-verified |
   | Database: S6C18-1..3 "the production server did not start" | the job never built the app before the HTTP-facing suite |
   | Database: C13-5 "the retention job deleted audit rows" | a GLOBAL count compared across a table that every suite writes to (append-only audit trigger on `schools`) |
   | Database: S6C3-3 "the truncated prefix is not in the declared order" | the assertion compared the database's collation order with JavaScript's `.sort()` |
   | Quality: S5C1-03 "a local database stays frictionless" | the test demanded a database on `127.0.0.1:55432`, which exists on a developer machine and nowhere else — and my first "fix" matched `/REFUSED/`, which `ECONNREFUSED` also matches |
   | Browser: "no view report card link" | three separate causes in sequence: the profile called `studentGuardians()`/`studentDocuments()` unguarded (they deny by THROWING, so every role without `guardians.manage` got the crash screen — a genuine defect, now fixed and pinned by a test); a remark lookup could take the page down; and finally the assertion itself did not wait for the streamed page |

   **The honest lesson is about the tests, not the code.** Every database failure above was a test
   measuring the machine (another suite's rows, the runner's collation, a developer's port) and
   reporting it as a product defect. The one real product defect — a pupil profile that crashed
   for every non-privileged role — was hidden behind them, and was only found once the browser job
   could name what it saw.
5. ~~`master` is not updated.~~ **Resolved at close.** PR #68 merged to `master` at
   `2026-12-08T23:17:24Z`, merge commit `0fa953d`; post-merge CI run `48185216099` is green on all
   six jobs. The branch `arena/d5b46d4e-new-school-management-saas-dev` is fully contained in
   `master`.
6. **`S4-06` is decided, and only half of it is built.** The owner's decision: a headmaster and
   admin may see every pupil; a **teacher only the pupils of their assigned classes**; a
   **bursar/accountant only pupils with financial records**; and a bursar who also teaches sees
   only their assigned classes.
   - *Teacher half — built and passing.* `20261203000095_teacher_sees_only_their_students.sql`
     and `visible_student_scope()` narrow a `teaching_only` membership to
     `teaches_student()`; `section6-cycle11-visibility-policy-cost.test.mjs` 9/9 covers the
     teacher, the leadership-who-also-teaches case, the guardian, the outsider and the
     no-membership case, and `C2-8` proves the export helper agrees with the policy row by row.
   - *Accountant half — built and passing.* `20261209000001_bursar_sees_only_billed_students.sql`
     adds a `bursar_scoped` flag to `visible_student_scope()` and `finance_scope()`, both
     enumerating one shared ledger predicate (`bursar_ledger()`: invoices, payments, fee lines,
     scholarships). MEASURED before/after as the app role on a three-pupil school: the bursar went
     from 3 pupils to 2 while every money row kept its payer name (invoices 2 = named 2,
     payments 1 = named 1), the headmaster and the owner were untouched, and a populated upgrade
     moved only the bursar (2 -> 1 pupils, export 2 -> 1 rows). `section6-cycle20-bursar-scope`
     14/14 covers the sabotage case (a pupil with no financial record is invisible, i.e. the pupil
     page's `notFound()`), the 404/API agreement, the voided-invoice and scholarship edge cases,
     the named-join invariant, the finance dashboard totals, the CSV export, the role-not-
     permission guard, the bursar-who-teaches case, the guardian/child/teacher non-regression and
     a no-ledger school.
     Two defects were found and fixed while building it, both by writing the test first:
     a first draft reused `is_teaching_only`'s role list, so a bursar who also taught matched no
     branch and saw the whole school; and the bursar branch first enumerated per row instead of
     joining. Narrowing the pupils without also narrowing `finance_scope()` would have blanked
     every payer name on every finance screen — that is why both bodies changed together.
   - *The finance surfaces* the owner named were each checked: invoice generation is a SECURITY
     DEFINER RPC with no pupil picker; both payment pickers already require
     `having sum(balance) > 0`; the CSV export calls `may_view_student` and follows the policy;
     unmatched payments already `left join` the pupil; the dashboard's "no invoice" tile counts
     over the caller's visible pupils, so it stays consistent with the rows beneath it.
     The whole DB suite was run on a database with and without the migration: 950/950 pass with
     it, and the same failure set appears in both when the runtime/auth URLs point at another
     database — an environment artifact, not a regression.
7. **`FI-02` is documented-latent** — the release journey names a report-card step the product
   does not have.
8. **Not measured at all:** non-`uuid` argument fuzzing, storage backend behaviour under the
   provider, SMS/email delivery against live providers, and multi-region/latency behaviour.

## 6. What the user must do

- ~~**Merge to `master`.**~~ **Done** — PR #68, merge commit `0fa953d` (see §8).
- ~~**CI has run and is green on `52ac9bb`.**~~ Superseded: green on the merged head
  `0fa953d`, runs `48183026585` (branch) and `48185216099` (`master`). Where the local table and
  CI disagreed earlier, the local run was right about the code and wrong about the environment:
  tests passed only because this sandbox had a database, extra rows, and a `C` collation.
- **What remains is owner verification, not engineering** — Neon target, SMTP/R2/provider checks,
  Vercel access, and a restore rehearsal. Those are named in §5 and §8 and in `docs/STATUS.md`;
  they are not defects this ledger can close.
- ~~Decide `S4-06`~~ — decided by the owner; see §5.6. Both halves are now built and passing.

## 6a. Report card, remarks, grading scales, signatures

Signed off separately, because "the whole project is green" is a weaker statement than "this
surface was attacked in both directions": see `V1-REPORT-CARD-REMARKS-GRADING-SIGNOFF.md` —
**COMPLETE and SECURE**, with its own gate table (boundary 19/19, grading and remarks 50/50,
ranking 10/10, scale arithmetic 10/10, signature sabotage 14/14, grading sabotage 8/8) and its own
list of what the signature does not claim.

## 7. Files in this ledger

| file | what it holds |
| --- | --- |
| `SWEEP-1-MULTI-ID.md` | 58 functions, 67 probes, 4 instrument corrections, 4 sabotages |
| `SWEEP-2-FORGED-SIGNATURES.md` | 3 forged-signature defects, the fix, 14 sabotage assertions |
| `SWEEP-3-GRADING-EDGES.md` | 401-point grid, 5 overlap shapes, both defences sabotaged |
| `V2-GRADING-AND-REMARKS.md` | the grading/remarks feature audit that preceded Sweep 3 |
| `FINAL-INTEGRATION-AUDIT.md` | cross-section integration round |
| `SECTION-1…6` | the per-section rounds and their JSON evidence |
| `section*-findings.json` | the machine-readable records counted in §1 |

Harnesses, all runnable and all leaving the database as they found it:

```
node --import tsx tests/audit/sweep-1-multi-id.mjs
node --import tsx tests/audit/sweep-1-sabotage.mjs
node --import tsx tests/audit/sweep-2-forged-authors.mjs
node --import tsx tests/sabotage/signature-guard.sabotage.mjs
node --import tsx tests/audit/sweep-3-grading-edges.mjs
node --import tsx tests/audit/sweep-3-sabotage.mjs
```

## 8. Close-out

**Closed: 2026-12-08.** This section is the handover record. It is written in the same spirit as
the rest of the ledger: what is true, what was done to prove it, and what it does not claim.

### 8.1 The launch

| item | value |
| --- | --- |
| final change | `S4-06` accountant half — `20261209000001_bursar_sees_only_billed_students.sql` |
| PR | **#68**, merged `2026-12-08T23:17:24Z` |
| merge commit on `master` | **`0fa953d`** |
| branch CI | run `48183026585` — six jobs green |
| post-merge `master` CI | run `48185216099` — six jobs green |
| gates | see the re-measured table in §4 |

### 8.2 What was handed over

| artefact | what it is for |
| --- | --- |
| [`ONBOARDING_CHECKLIST.md`](../operations/ONBOARDING_CHECKLIST.md) | the school-level setup order, role by role, and the sharp edges that look like bugs |
| `docs/operations/` | infrastructure runbooks: migrations, backups, scheduled jobs, alert routing, Vercel runtime, payment reconciliation |
| `docs/FRESH-START.md` | provisioning a tenant: Neon, Better Auth, R2, first owner |
| `docs/STATUS.md` | what is built versus what the owner must verify |
| this ledger + `V1-REPORT-CARD-REMARKS-GRADING-SIGNOFF.md` | what was measured, and what a signature does not claim |

### 8.3 The closing lesson

The two defects that mattered most in the final stretch were found by **writing the test first**,
not by reading code:

- `S4-06`'s first draft reused `is_teaching_only`'s role list — which lists `accountant` — so a
  **bursar who also taught matched no branch and saw every pupil in the school**. The owner's own
  statement of the rule ("a bursar who also teaches sees only their assigned classes") is what the
  test encoded, and it failed on the first run.
- Narrowing the pupil scope without also narrowing `finance_scope()` would have left invoices
  readable with a **blank payer name** on every finance screen. The invariant that caught it was
  one line — *rows visible == rows whose pupil name is readable* — and it is now a permanent test.

Neither was visible in a code review of either function. Both were obvious the moment the
behaviour was measured as the role that experiences it.

### 8.4 What is still not true

- §5 stands in full. Closure does not mean every state is proven; it means every **known** defect
  was proved, fixed and re-run, and the gates pass on the merged head.
- `FI-02` remains **documented-latent**: the release journey names a report-card step the product
  does not have.
- Release remains **READY AFTER LISTED OWNER ACTIONS** per `docs/STATUS.md` — provider, Neon role,
  Vercel and restore verification are owner actions, not code.

### 8.5 Standing down

The audit programme is **complete**. No further audit cycles are opened from this ledger. Work
continues under **Operations and Customer Success**: onboarding, support, and the operational
runbooks. A future finding that is a *product defect* should be recorded as a new finding with its
own reproduction, in the same shape as §1 — not appended here.
