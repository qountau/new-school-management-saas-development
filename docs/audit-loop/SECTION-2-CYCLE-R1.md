# SECTION 2 — PAYMENTS, FEES AND FINANCIAL INTEGRITY
## Cycle R1 — code defects, fixes and evidence

- **Baseline SHA (start of Section 2):** `53e3936` (0-line diff vs `master` `8e520fc`, Section 1 merged at PR #32)
- **Baseline schema:** 89 migrations
- **End of cycle:** 90 migrations, `HEAD` = the commit containing this document
- **Migrations:** 90 (89 at baseline + `20261203000046_money_integrity_overpayment_and_idempotency.sql`)
- **Gate status at end of cycle:** `test:db` 346/346 · `npm test` 243/243 · `test:migrations` 39+51 ·
  `test:migrations:populated` 2/13/8 · `typecheck` clean · `lint` clean · `build` clean
- **Production / real-provider acceptance: NOT VERIFIED** (deliberately out of scope for this phase)

All findings were reproduced against a **local disposable PostgreSQL** with synthetic fixtures.
No production system, no Neon branch, and no real AzamPay call was contacted.

---

## 1. Payment and order state machines

### 1.1 School-fee gateway order (`public.gateway_orders`)

```
                 create_gateway_order()          [advisory lock per invoice]
                            |
                            v
                       +---------+   same amount requested again
                       | pending |<--- returns the SAME order (reused=true)
                       +---------+
                         |     |
   provider reachable    |     |  cancel / expire / superseded by a new order
   status=processing     v     v
                 +------------+  +-----------+  +---------+
                 | processing |->| cancelled |  | expired |--+
                 +------------+  +-----------+  +---------+  |
                       |                                       |
      verified settle  |                                       | verified settle
      (single-use      v                                       | of a REAL charge
       token, amount   +------------------+                    | arrives late:
       + currency       |                  |                    v
       re-validated)   v                  v             unmatched_payments
                  +------+   invoice already fully      (pending_review,
                  | paid |   credited -> over_payment   reason=late_after_closure)
                  +------+   review row, order -> paid
                    |    |
   provider confirms|    | refund_payment(provider_reference)
   failure          |    v
                    v  +----------+
               +--------+ refunded |  terminal. A repeat settlement returns
               | failed |          |  {status:'rejected',reason:'payment_refunded'}
               +--------+----------+  and records a rejected_after_refund event.
```

Rules enforced in the database:

| Transition | Actor | Evidence required |
|---|---|---|
| `pending → paid` | `settle_verified_gateway_order(token)` | single-use token from `issue_settlement_token()` (provider-verified amount + currency + transaction id) |
| `pending → processing` | `record_gateway_verification_result()` (`settlement_service`) | provider status response |
| `pending/processing → failed` | `record_gateway_verification_result()` | provider status `failed` |
| `pending/processing → cancelled` | school member with the online-payment permission | explicit cancel |
| `pending/processing → expired` | cron / `create_gateway_order()` supersede | provider confirmed no payment, or superseded by a new order |
| `cancelled/expired → paid` | **forbidden** (DB trigger + function guard) | a real charge is diverted to `unmatched_payments` instead |
| `paid → refunded` | `refund_payment(school, payment, provider_reference, reason)` | `finance.approve_refund` + provider refund reference + reason; audited |
| `paid → *` (other) | **forbidden** | settled money is immutable; corrections are reversals |
| `refunded → *` | **forbidden** | terminal state; re-settlement returns a typed refusal and records `rejected_after_refund` |

**Invariants**
1. A closed order (`cancelled` / `expired` / `failed`) can never become `paid` (trigger-guarded, cycle R1 test `database invariant: a closed order can never become paid`).
2. At most ONE open (`pending` / `processing`) order exists per invoice — `gateway_orders_one_active_per_invoice` (S2-001 fix).
3. `paid` implies exactly one `payments` row, one `receipts` row and one `payment_allocations` row for that order's invoice, **or** exactly one `unmatched_payments` row when the money could not be credited.
4. `gateway_orders.amount/currency` is snapshotted at creation and re-checked at settlement; the client never supplies the settled amount.

### 1.2 Platform subscription order (`public.platform_checkout_orders`)

```
pending ──claim(FOR UPDATE SKIP LOCKED + lease)──> processing ──verified──> paid
   │                                                  │
   │ poll/webhook/cron                                ├── provider "not paid" after window ──> expired
   └── cancelled (admin)                              └── real charge after close ──────────> unmatched_payments
```

**Invariants**
5. Entitlement (`school_subscriptions.status/renews_on`) changes only from `_platform_apply_payment()` (verified settlement) or an explicit platform-admin action (`platform_change_plan`, `record_platform_payment` restricted to `bank_transfer` / `manual`).
6. `record_platform_payment()` refuses `mobile_money` — mobile money must travel the verified path.
7. A platform invoice is payable only while `status = 'issued'`; the amount must equal `total_amount` exactly.
8. Overlapping workers cannot process the same order: claim is `FOR UPDATE SKIP LOCKED` with a lease; a second worker gets the remainder.

### 1.3 Payment / allocation / receipt

```
recorded (confirmed) ──allocate──> payment_allocations ──> invoice_balances.balance
        │
        ├── reversal (reversals are separate rows; the original is never mutated)
        └── unmatched resolution (`resolve_unmatched_payment`, one use per row)
```

**Invariants**
9. `payment_allocations` sum per invoice never exceeds the invoice total (enforced at `record_payment`/settlement).
10. An idempotency key identifies exactly one (school, student, amount, invoice) payment. Reuse across invoices is rejected (S2-002 fix).
11. A payment used to resolve one unmatched row cannot resolve another.
11a. A refunded payment is never reported as `paid`: the order, the payment and the public
`/pay/<token>` page all report the refund, and the invoice becomes owed again.
11b. Every refund carries the provider's refund reference (audit row + reversal reason), so it can be
reconciled against a provider statement.
12. Cash may omit a provider reference; non-cash methods require a unique normalised reference.

---

## 2. Findings, fixes and reproductions

| ID | Severity | Status | Summary |
|---|---|---|---|
| S2-001 | **High** | Fixed + regression test | A genuine over-payment was destroyed instead of preserved for review |
| S2-002 | **Medium** | Fixed + regression test | Idempotency key reuse across invoices reported success for money never applied |
| S2-003 | — | **Withdrawn (not a defect)** | `invoices.status ∈ {issued,void}`; settlement is derived from `invoice_balances` |
| S2-004 | **Low/Medium** | Fixed + regression test | School webhook secret silently fell back to `CRON_SECRET` (shared secret across two trust boundaries) |
| S2-005 | **Low** | Fixed + regression test | Webhook body cap compared UTF-16 code units, so up to 2× the intended bytes were accepted |
| S2-006 | **Low** | Fixed + regression test | `create_gateway_order()` accepted fractional amounts that the provider checkout must then reject |
| S2-007 | **Medium** | Fixed + regression test | A refunded online payment kept reporting `paid`, and re-settling it returned success while crediting nothing |
| S2-008 | **Low** | Fixed + regression test | The manual-payment form rendered an EMPTY idempotency key until a `useEffect` ran, so an early submit failed with "Idempotency key is required" |

### S2-001 — genuine over-payment was lost (High)

**Defect.** `gateway_orders` had no one-open-order-per-invoice constraint, so two orders (and two
settlement tokens) could compete for one invoice. The losing settlement called `record_payment`,
which raised `22023 Online order exceeds the outstanding balance`, aborting the transaction
**before** `record_unmatched_payment()` could run. The real charge disappeared: `unmatched_payments = 0`,
the order stayed `pending`, and the customer's money was unreconciled and invisible to finance —
directly contradicting `docs/finance/LATE_PAYMENT_POLICY.md` ("a genuine successful charge is NEVER
discarded").

**Measured before the fix** (`.cache/s2-overpay.mjs`):
```
two active orders created for ONE invoice: pay261204-dcd6b624 + pay261204-dcd6b624
settle #1: paid      settle #2: DENIED 22023
unmatched_payments rows: 0     second order status: pending     payments recorded: 1
```

**A second, independent trap.** Even after routing to the review queue, the insert failed with
`23514 unmatched_payments_reason_check`: the vocabulary could only express provider disagreements
(`late_after_closure`, `amount_mismatch`, `currency_mismatch`, `invoice_not_open`), so an over-payment
had no legal reason code. The money was still lost — only the error changed.

**Fix** (`db/migrations/20261203000046_money_integrity_overpayment_and_idempotency.sql`)
- `gateway_orders_one_active_per_invoice` — partial unique index on `(school_id, invoice_id)` for
  `status in ('pending','processing')`.
- `create_gateway_order()` — advisory lock per invoice; an identical request returns the **same**
  order (`reused: true`, idempotent checkout); a **different** amount supersedes the previous order
  (`expired` + `close_reason = superseded_by_new_order_for_<amount>` + a `cancel` `gateway_events` row)
  instead of blocking every future checkout on that invoice.
- `settle_verified_gateway_order()` — credit the invoice when possible; when the invoice is already
  settled, route the genuine charge to `unmatched_payments` (`reason = over_payment`) and close the
  order as `paid` with `close_reason = over_payment_held_for_review`.
- `unmatched_payments_reason_check` — added `over_payment` and `duplicate_payment`.

**Verified after the fix** (`.cache/s2-overpay2.mjs`):
```
invoice balance after cash payment: 0.00 (order still open)
settle the open online order against a fully-paid invoice:
  {"policy":"duplicate_or_over_payment","reason":"over_payment","status":"unmatched"}
unmatched=1 reason=over_payment amount=100000.00 | payments=1 sum=100000.00
order2=paid/over_payment_held_for_review
PASS: over-payment preserved for review
```

**Positive-path control.** The first version of the fix returned any open order regardless of the
requested amount; the *existing* suite caught it (`amount mismatch on settle is rejected` expected
25 000 but received the open 100 000 order). That is the silent-mis-charge case, so the reuse branch
now requires an identical amount and supersedes otherwise. Re-verified: same amount → same order id;
different amount → new order, old one `expired` + auditable.

### S2-002 — idempotency key reuse across invoices (Medium)

**Defect.** `record_payment()`'s replay branch matched `student_id` and `amount` but **not** the
invoice. Reusing a key on a second invoice returned the first payment id — the caller saw success
while invoice #2 was never credited.

**Measured before the fix** (`.cache/s2-idem-late.mjs`):
```
payment against invoice #1: 0da0af6b
SAME key, invoice #2 -> SILENTLY RETURNED EXISTING PAYMENT 0da0af6b
allocations: 1
```

**Fix.** The replay branch now also requires the existing payment to be allocated to the requested
invoice; otherwise `22023 Idempotency key was already used for a payment against a different invoice`.

**Verified after the fix:**
```
SAME key, invoice #2 -> REJECTED 22023 Idempotency key was already used for a payment aga...
invoice total=100000.00; after 40000 partial -> balance=60000.00 status=issued
after remaining 60000 -> balance=0.00
```
Partial payment still behaves correctly (positive control), and re-sending the **same** key for the
**same** invoice still returns the original payment id.

### S2-003 — withdrawn, not a defect

A settlement attempt raised `23514 invoices_status_check` after I added a trigger that promoted an
invoice to `paid`. Inspection showed `invoices_status_check`: `CHECK (status = ANY (ARRAY['issued','void']))` —
settlement is **derived** from `invoice_balances`, and `'paid'` is not a legal invoice status. The
trigger was removed; inventing a status would have broken every settlement. **Do not re-fix.**

### S2-004 — school webhook secret fell back to `CRON_SECRET` (Low/Medium)

`src/app/api/payments/azampay/webhook/route.ts` used
`process.env.SCHOOL_WEBHOOK_SECRET ?? process.env.CRON_SECRET`. One secret then authorised two
different trust boundaries (scheduled maintenance and a provider-facing callback), so a leak of
either granted both and neither could be rotated alone.

**Fix.** Only `SCHOOL_WEBHOOK_SECRET` is accepted; if it is unset the route fails closed with 503.
`.env.example` and the route documentation were updated to state that there is no fallback.
Behaviour is unchanged in the failure direction (the route still does not settle anything — it
returns `202 IGNORED` because MNO checkout has no verified callback contract).

### S2-005 — body size cap compared UTF-16 units (Low)

Both webhooks compared `rawText.length > MAX_BODY_BYTES`; `.length` counts UTF-16 code units, so a
multi-byte body could reach roughly twice the 64 KB cap. Now both compare
`Buffer.byteLength(rawText, "utf8")`.

### S2-006 — fractional online order amounts (Low)

The checkout action validates `^[1-9]\d{0,11}$` and converts with `toSafeWholeAmount()`, which throws
for fractional minor units — but `create_gateway_order()` itself accepted `0.01`. An order could
therefore be created that is guaranteed to fail at the provider boundary, and the failure surfaced
as a 500 rather than a clear refusal.

**Fix.** `create_gateway_order()` now refuses anything that is not a whole currency unit
(`22023 Online payment amounts must be a whole number of currency units (0.01). Instead ask for 0 or 1`).
Verified: `null`, `0`, negative, `0.005`, `0.01` and over-balance are all refused and **no order row is
created**; a whole-unit amount still succeeds (positive control).

**Near-miss worth recording.** The first application of this guard landed in *two* functions because
the patch text matched twice: it was also inserted into `record_payment()`. That would have made
legitimate cash/bank payments with minor units (e.g. `50000.10`) impossible — the existing suite
caught it immediately (`finance integrity → payment is idempotent`). The guard was removed from
`record_payment()`; only `create_gateway_order()` keeps it. This is exactly why a behaviour-changing
fix must ship with the full positive-path suite, not just its own new test.

### S2-007 — a refunded order still reported `paid` (Medium)

**Defect.** There was no refund state on `gateway_orders` and `payment_reversals` carries no provider
columns. After `reverse_payment(..., 'refund', ...)`:

| Observation | Value |
|---|---|
| `payments.status` | `reversed` |
| `gateway_orders.status` | **`paid`** (unchanged) |
| parent's `/pay/<token>` page | **"Payment received"** |
| `payments.public_gateway_order(token)->>'status'` | **`paid`** |
| a later verified settlement of the same order | **`{"status":"paid"}` — success, invoice not credited** |

So the school was shown as paid for money that had been returned, and a repeat provider notification
was reported as a successful settlement while `invoice_balances.balance` went back to the full amount.
Neither the reversal nor the order carried the provider's refund reference, so the refund could not be
reconciled against a provider statement.

**Fix.**
- `gateway_orders_status_check` gains `refunded`; the public page, the order list filter and both
  languages (`en`/`sw`) understand it.
- `refund_payment(p_school, p_payment, p_provider_reference, p_reason)` — requires
  `finance.approve_refund`, a provider refund reference (>= 4 chars) and a reason (>= 5 chars);
  reuses the audited `reverse_payment(..., 'refund', ...)` path (so `payment_reversals` stays
  append-only, with the provider reference folded into its reason), moves every order settled by that
  payment to `refunded`, and writes an audit row carrying the provider reference.
- `settle_verified_gateway_order()` now **returns** `{status:'rejected', reason:'payment_refunded',
  terminal:true}` for a `refunded` order and records a `gateway_events` row.

**Why a return, not `raise`.** A raised exception rolls the `gateway_events` row back with it, so the
anomaly left **no trace** — the first attempt at this fix failed its own test for exactly that reason
(`rejected_after_refund` count 0). Returning a typed refusal lets the evidence commit, and the caller
(`src/lib/payments/webhook.ts`) maps it to an explicit `409` instead of a success.

**Verified.** `refund_payment` refuses a missing provider reference (`22023`) and a short reason,
refuses a caller without `finance.approve_refund` (`42501`); after a refund the order, the public page
and the payment all report the refund, the invoice is owed again, the audit row holds `AZRF-9001`;
re-settling returns the typed refusal and writes exactly one `rejected_after_refund` event.

### S2-008 — the manual payment form rendered an empty idempotency key (Low)

**Defect.** `src/components/ui/Form.tsx` → `IdempotencyKey` initialised its state to `""` and filled it
in `useEffect`. A submit that beats the effect (slow hydration, keyboard submit, fast double-click
before the first effect flush) posts `idempotency_key=""`.

**Measured impact — and an important correction to the first hypothesis.** The server already refuses
a blank key, so this is **not** a duplicate-payment hole: two blank-key submissions produce
`22023 Idempotency key is required` twice and **0 payments**. The real damage is that a form whose
purpose is safe resubmission fails with a confusing error, and the protection it advertises is absent
for that window. (The database also enforces `payments_unique_reference` for every non-cash method, so
a replay with the same reference cannot double-credit either.)

**Fix.** The key is generated eagerly with a lazy `useState` initialiser and rotates only after a
successful save, so it is present and stable from the first paint.

---

## 3. Required regression scenarios (12) — evidence

| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | duplicate valid webhook → exactly one payment/receipt/allocation | **PASS** | `.cache/s2-settle.mjs`; `tests/db/online-payments.test.mjs` "replaying a verified settlement is idempotent"; `tests/db/section2-money-integrity.test.mjs` |
| 2 | concurrent duplicate webhook + poll → one settlement | **PASS** | `.cache/s2-race.mjs` — two different tokens, same order, concurrent → identical `payment_id`; `platform_poll_allowed` 8 s cooldown per order |
| 3 | invalid/missing signature or bearer → no state change | **PASS** | `bearerMatches()` constant-time compare; platform webhook 503/401 before any DB write; `.cache/s2-probe.mjs` 21/21 denial checks |
| 4 | valid auth but wrong amount/currency/order/school/invoice → no settlement | **PASS** | `.cache/s2-settle.mjs`: wrong amount/currency rejected at mint (`22023`), platform token on a school order → `P0002`; `settlement_service`-only token issuance |
| 5 | over/under/partial/late each follow defined behaviour | **PASS** | over → `over_payment` review row (S2-001); partial 40 000 + 60 000 exact; under-payment cannot exceed balance (`22023`); late-after-cancel → `late_payment_review` / `late_after_closure`; refund → `refunded` + typed refusal on any later settlement (S2-007) |
| 6 | same idempotency key across different school/invoice rejected | **PASS** | S2-002 fix; key is scoped to `(school, key)` and now also to the invoice |
| 7 | two concurrent settlements on one invoice cannot double-pay | **PASS** | `.cache/s2-race.mjs`: same order → identical payment id; two orders → second denied `22023 exceeds the outstanding balance by 100000`; `invoice total=300000 allocated=200000` |
| 8 | duplicate/overlapping cron runs do not duplicate invoices, late fees, reminders, renewals | **PASS** | `.cache/s2-cron-race.mjs`: overlapping invoice generation → 1 invoice; overlapping late-fee runs → 1 application; later weekly run adds only the new period; `late_fee_applications(invoice_id, rule_id, period_key)` unique + `invoices_one_per_structure_term` unique; renewal idempotency covered in `tests/db/platform-settlement.test.mjs` |
| 9 | unmatched resolution cannot credit another school's or a closed/paid invoice | **PASS** | `.cache/s2-unmatched-9.mjs`: cross-school → `42501`; wrong payment → `22023`; reused payment → `22023`; already-resolved → `55000`; only `provider_confirmed` evidence may be applied |
| 10 | fee calc and installment sums exact across rounding edges | **PASS** | `.cache/s2-math-10.mjs`: 8 splits (incl. `0.03/3`, `1000000.01/24`, `77.77/11`) sum exactly in both JS and SQL and are byte-identical; 6 percentage edges match `round(numeric,2)` |
| 11 | subscription entitlement only after trusted settlement or authorised platform action | **PASS** | `.cache/s2-sub-11.mjs`: owner cannot call `record_platform_payment` (`42501`), cannot execute `_platform_apply_payment` (`42501`), cannot update `school_subscriptions` (`42501`), direct invoice mark-paid affects **0 rows** (RLS); `mobile_money` via the manual path → `22023` |
| 12 | quota races cannot exceed capacity | **PASS** | `.cache/s2-quota-race.mjs`: two real concurrent sessions, one student slot → `fulfilled=1 actual_students=1`, loser `54000 Plan capacity limit reached` |

---

## 4. Check matrix A–G — outcome

| Check | Outcome | Notes |
|---|---|---|
| **A** Payment trust boundary | **PASS** | `src/app/api/payments/platform/checkout/route.ts` re-verified by reading: the amount is always `invoice.total_amount` (never the request body), authorization (`settings.manage` or platform admin) runs before provider readiness, the invoice is bound to the school, ambiguous provider errors leave the order reconcilable with an explicit warning instead of a claimed success; `settlement_service`-only token issuance; `settle_verified_*` re-validates amount + currency + domain; browser redirect/poll never settles without provider confirmation; wrong domain → `P0002`; body caps in bytes (S2-005) |
| **B** Idempotency / replay / concurrency | **PASS after S2-001/S2-002** | unique `(school, invoice)` open-order index; advisory locks on order creation and `record_payment`; `FOR UPDATE SKIP LOCKED` + lease for workers; single-use tokens |
| **C** Amount / currency / fee math | **PASS** | BigInt cents in TS, `numeric(14,2)` in SQL, no float money; installments exact; `toSafeWholeAmount()` rejects fractional minor units |
| **D** State machines and invariants | **PASS** | §1 above; `invoices.status` correctly limited to `{issued, void}` |
| **E** Reconciliation and unmatched | **PASS** | evidence-preserving queue; `provider_confirmed` required to apply; one use per row; `provider_conflict` escalation; late-payment retention |
| **F** Subscription and quota integrity | **PASS** | §3 scenario 11/12; quota enforced inside a definer trigger, not in the router |
| **G** Jobs, time, logging | **PASS (with noted gaps)** | workers claim with leases and bounded budgets; logs are structured and redacted (no tokens/phones/raw bodies); `provider-unreachable` never marks an order paid |

### Accepted, documented gaps (no code defect)
- **Cash payments may omit a reference, so two identical cash entries are both accepted.** This is a
  deliberate design allowance, not an oversight: `normalize_payment_reference('cash', null)` returns
  NULL (cash is recorded from a receipt book, not a provider transaction), `receipts_payment_id_key`
  and `receipts_school_id_receipt_number_key` still guarantee one receipt per payment and unique
  receipt numbers, and the idempotency key still stops a *retry* from duplicating. Deciding whether two
  identical cash amounts are one mistake or two real payments is a human judgement that the software
  must not make silently. Recorded here so a future review does not re-raise it as a defect.
- `decryptSecret()` passes through non-`enc:v1:` values as legacy plaintext. This is intentional
  migration compatibility, bounded by `scripts/secrets-reencrypt.mjs`; the residual risk is that a
  stored value is trusted as-is. Reducing it requires a rotation, which is explicitly deferred.
- Production acceptance for the real AzamPay contract (signature/callback format) remains
  **NOT VERIFIED** and must be conducted by the owner against a sandbox account.

---

## 5. Files changed in this cycle

| File | Change |
|---|---|
| `db/migrations/20261203000046_money_integrity_overpayment_and_idempotency.sql` | new: S2-001 index + `create_gateway_order` / `settle_verified_gateway_order` rewrites + `unmatched_payments_reason_check` extension; S2-002 `record_payment` idempotency |
| `tests/db/section2-money-integrity.test.mjs` | new: 12 permanent regressions (S2-001 ×3, S2-002 ×2, S2-004, S2-005, S2-006, reason vocabulary) |
| `src/app/api/payments/azampay/webhook/route.ts` | S2-004 secret fallback removed; S2-005 byte-size guard |
| `src/app/api/payments/platform/webhook/route.ts` | S2-005 byte-size guard |
| `src/lib/payments/webhook.ts` | S2-007: maps the typed `rejected` settlement answer to `409`, never success |
| `src/app/pay/[token]/page.tsx`, `src/dal/payments.ts`, `src/lib/i18n/payments.ts` | S2-007: `refunded` state in the public page, the order filter and `en`/`sw` copy |
| `.env.example` | documents that the school webhook secret has no fallback |

## 6. Outstanding (deferred, non-blocking for the code phase)

1. Production/sandbox acceptance of the real AzamPay callback + status contract — owner-run.
2. Neon runtime and Vercel deployment verification — deferred per the user's instruction.
3. Optional secret rotation to eliminate legacy plaintext gateway credentials.
4. Outbound refunds are OPERATIONAL: AzamPay MNO checkout exposes no refund API, so
   `refund_payment()` records the refund the school performs in the provider portal (it requires the
   provider's reference). Automating the call itself needs a provider contract the owner must confirm.
5. `gateway_orders.status` for legacy rows: the `refunded` state applies to payments refunded after
   this migration. Order rows whose payment was reversed before it stay `paid`; they are historical
   facts and were not rewritten. If the owner wants them reconciled, it is a one-off, audited backfill
   to run deliberately — not part of the code fix.
