# Sweep 3 — the grading edge case

**Question.** Do 69.5%, 0% and 100% always map to exactly one grade, and is an overlapping
range mathematically impossible?

**Answer, measured:** yes to both, and the resolver needed no fix. Under the scale a school
actually publishes — A 80–100, B 70–79, C 0–69 — the measurement is:

| percentage | grade | why |
| --- | --- | --- |
| 0 | C | the floor of the scale |
| 69 | C | top of C |
| 69.5 | **C** | 69.5 has not reached the 70 threshold for B |
| 69.99 | C | still short |
| 70 | B | the threshold itself earns B |
| 79.5 | B | above 70, below 80 |
| 80 | A | the threshold |
| 99.99 | A | top of A |
| 100 | A | the ceiling |

Across a 0.25-step grid of 0…100 (401 points): **401 of 401 graded, 401 of 401 agreeing**
between the TypeScript resolver used by the settings form and the SQL resolver used by the
report card. A pupil is never left with a blank grade.

Overlap is refused by the database, not by convention: `school_grading_scales_no_overlap` is an
exclusion constraint (`numrange(min, max, '[]') WITH &&` per school). Five overlapping shapes
were attempted — a true overlap, a single-point touch, containment, identical bands, and a
decimal overlap — and all five were refused with `23P01`, while `validateScale()` refused each
one with a readable reason so the form never offers to save what the database will reject.

## The correction this sweep forced — on my own expectation

My first harness asserted that 69.5% should earn **B**. The resolver returned **C**, and the
resolver was right: the rule is that a percentage earns the band with the highest lower bound it
has *reached*, so a pupil must reach 70 to earn B. The failure was in the audit, not the product.

That is recorded here rather than quietly fixed, because the opposite reflex — trusting the
finding and "fixing" the resolver — would have introduced a real bug into a working system.
The rule is a decision, not an accident, so it is now stated in `src/lib/grading.ts` and in the
table above: **69.5% earns C.**

## Proving the sweep can see what it claims

`tests/audit/sweep-3-sabotage.mjs`:

| sabotage | the sweep's answer |
| --- | --- |
| the exclusion constraint dropped | `the database accepted a true overlap — expected 23P01, got no error` (×5 shapes) |
| the resolver replaced by `between min and max` | `the percentage 69.5 earned no grade at all — a pupil would print blank`, and `resolvers disagree at 69.5` |
| both restored | clean again |

The naive resolver is the exact defect this design exists to avoid: with integer bands, 79.5
matches no interval and the report card prints nothing.

## What is measured, and what is not

Measured:

- 401-point grid across 0…100, both resolvers, one school, one published-shaped scale.
- Five overlapping shapes against the live exclusion constraint.
- Three legal-but-sharp shapes: a single 0–99 band (100 still grades), a scale starting at 60
  (59.9 resolves to null deliberately, not to the weakest letter), and 101 one-point bands
  (69.5 → G69).
- Sabotage of both defences, database restored, `tests/db/grading-and-remarks.test.mjs` 50/50
  and `npm test` 523/523 green afterwards.

Not measured:

- Marks whose percentage is computed from a real exam (the percentage is supplied directly
  here); rounding inside `report_card()` is covered by the V2 tests, not this sweep.
- Scales larger than 101 bands, or names longer than the column allows — validation bounds
  exist in `src/lib/grading.ts` and are covered by the unit tests.
- What the report card *renders* when no scale exists at all; that path is covered by
  `tests/db/report-card-boundary.test.mjs`.
