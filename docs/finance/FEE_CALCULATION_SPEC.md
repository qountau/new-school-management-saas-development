# Fee calculation specification (authoritative)

One implementation drives every path: SQL `public.compute_fee_lines()` is used by **preview**
(`preview_student_fees`), **invoice generation** (`_invoice_engine`, behind `generate_invoices_v2`,
`generate_invoices_core`, term generation, the daily job and enrolment billing). The TypeScript mirror is
`src/lib/fees/*`. `tests/db/fee-engine.test.mjs` proves identical line totals (parity).

All money is exact: BigInt cents in TypeScript, `numeric(14,2)` in SQL. Percentages round **half up** to 2 dp.

1. **Items** – compulsory always; optional only if opted-in (`custom_amount` overrides). Order: compulsory first, category name, item id.
2. **Billing period** (P1-12) – key per cycle, billed at most once per (item, student, key) via the `fee_item_charges` ledger:
   `one_time` `once` · `annual` `Y:<academic year>` · `term` `T:<term|none>` · `monthly` `M:YYYY-MM` · `custom` `C:<n-month block>` (requires `custom_interval_months`).
   Voiding an invoice releases its periods.
3. **Discounts** (P1-9) – per item, rules by (created_at, id); each eligible rule: percentage or fixed, capped by **its own** `max_amount`; total capped at the item amount.

   | kind | eligibility |
   |---|---|
   | `sibling` | rank ≥ 2 (distinct siblings, P1-11) and `nth_child` null or equal |
   | `employee_child`, `staff` | approved, in-date `student_discount_eligibility` row of that kind |
   | `custom` | approved, in-date eligibility row bound to **that** rule |
   | `early_payment` | not an invoice-time discount; recorded as an adjustment when payments cover *(amount due − discount)* on/before `due_on − early_payment_days` |

   Misconfiguration is rejected by constraints (`early_payment` needs days; `nth_child` only for sibling; percentage ≤ 100).
4. **Scholarships** – per item on *(amount − discount)*, ordered by (created_at, id); `max_amount` is a **cumulative** cap per scholarship across the invoice (P1-13); never exceeds the remaining item amount.
5. **Late fees** (P1-10) – penalty period starts the day after `due_on + grace_days`; weekly `weekly:<n>` (7-day blocks), monthly `monthly:<n>` (calendar-month blocks), `once`. One row per (invoice, rule, period) in `late_fee_applications` (UNIQUE) is claimed **before** the penalty is written.
6. **Installments** (P1-14) – `total` in minor units split into *n*; remainder cents go to the **last** installments; due dates `first_due + (i−1)·interval`. Deferred constraint trigger requires the sum to equal the invoice total exactly. Payments fill installments oldest-first (`installment_status` view); adjustments beyond the schedule are shown as `unscheduled_adjustment`.
