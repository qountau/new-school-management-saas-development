# Sweep 2 — the forged signature

**Question.** Every table with a `created_by` / `updated_by` column records who did something.
Can a user write someone else's id into that column — and then the record claims an author who
never touched it? A forged signature survives every permission check, because the permission
check asks *may you write this row*, never *may you sign it*.

**Answer, measured:** the attack surface was real and the probe found it. A `school_admin` could
insert a `students` row and an `admissions` row whose `created_by` named the school **owner**.
The row read back signed by the owner. Fixed in
`db/migrations/20261208000001_signature_integrity.sql`.

The fix is a single trigger, `enforce_signature_integrity()`, attached to 29 authorship columns
on 29 tables, with one rule:

| operation | rule |
| --- | --- |
| INSERT, column omitted | the session (`auth.uid()`) is recorded — the app never sends the column |
| INSERT, column names someone | allowed: recording *who took the admission* is attribution, not impersonation |
| UPDATE | the original signature is immutable; a row cannot be re-signed after the fact |
| UPDATE of `updated_by` | may only ever be the caller — it means "who is saving this now" |

## What the instrument measured, and what it got wrong first

`tests/audit/sweep-2-forged-authors.mjs` builds two tenants and, for every table with a signature
column **and** a direct write policy, attempts an insert forgery and an update forgery, then reads
the row back as the owner.

Four versions of this instrument were wrong before it told the truth. Each error is recorded
because each one would have produced a confident, false answer:

1. **The caller was the victim.** The fixture's role lookup silently fell back to the owner, so
   every "signed by the owner" result was trivially true. The harness now refuses to run if the
   forgery caller equals the victim identity.
2. **The rows were pre-signed by the victim.** The UPDATE probes re-signed rows the *owner had
   created*, so "reads back as the owner" was true before any forgery. Each update probe now
   asserts the row is signed by the actor **before** the attempt, and reports
   `invalid (not signed by actor)` rather than a finding when it is not.
3. **The caller could not write the table.** A plain `teacher` was refused `42501` everywhere, so
   13 insert probes proved nothing. The caller is now `school_admin`, and refusals are reported
   as `unproven`, never as protection.
4. **A refusal is not a pass.** The table above shows 10 columns the instrument could *not*
   exercise (permission refused, or a constraint error in the fixture). They are listed as
   unproven in the results — not as clean.

## The first fix was wrong, and the suite said so

The first version refused **any** client-named author on INSERT. That is stricter than the
product allows, and 16 database tests failed: recording the colleague who took an admission is
a legitimate workflow. The rule was corrected to protect the operation that actually launders a
record — **re-signing a row that already exists** — and the test suite went from 920/936 to
936/936.

## Defence in depth, measured rather than assumed

Removing the trigger alone did **not** let the forgery through: `authenticated` holds no UPDATE
grant on `students.created_by` (INSERT + SELECT only), so the grant refuses first. The trigger is
the second layer. The sabotage test therefore removes both layers to prove the trigger does
anything, and asserts each layer separately:

- layer 1 — no `UPDATE` grant on the signature column;
- layer 2 — with the grant added and the trigger dropped, the row **is** re-signed as the owner;
- restore — on a fresh row the re-sign is refused again.

`tests/sabotage/signature-guard.sabotage.mjs` — 14 assertions, all passing.

## What is measured, and what is not

Measured:

- 21 tables probed in two directions (42 attempts), 19 exercised at least once.
- 3 forged-signature defects found before the fix — `students` INSERT, `admissions` INSERT,
  `admissions` UPDATE — all closed.
- Guard verified in both directions by sabotage, with the database restored and 936/936 db tests,
  `check:rls` and `audit:rls` green afterwards.

Not measured:

- The 10 columns reported `unproven` above.
- Tables with a signature column but **no** direct write policy (definer-only): the author is set
  inside a `SECURITY DEFINER`, which Sweep 1 covers for tenant isolation but which this sweep did
  not test for signature honesty.
- Whether the UI *shows* the signature it stores. This sweep proves what is written, not how it is
  displayed.
- Concurrency: two sessions racing to write the same row are not covered.
