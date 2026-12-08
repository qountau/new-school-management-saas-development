# Section 2 — Financial Integrity, deep adversarial re-audit

**Baseline SHA: `a5924f077cebc47d34d61a00ee9a9752d59b644f`** (the commit that closed Section 6).

Scope: the financial DALs (`src/dal/finance.ts`, `unmatched-payments.ts`, `platform.ts`), the money SQL
functions (`record_payment`, `reverse_payment`, `adjust_invoice`, `void_invoice`, `close_financial_period`,
`record_platform_payment`, `settle_verified_*`, `create_gateway_order`), the expense approval workflow,
the cron dispatcher, and the finance RLS policies and triggers.

Rules observed: no new features; complete function bodies rewritten when a fix is needed; every finding
carries the exact command that reproduces it; every fix is sabotage-tested.

---

## Cycle 1 — concurrency, replay, state machine, maths, privilege

Every probe ran as the application role (`set local role authenticated`) with a real membership and a
real role, on a disposable database. Actor permissions mirror the product's seeded roles: accountant/
bursar = `students.view, finance.view, finance.manage_fees, finance.record_payment, finance.manage_expenses,
reports.view, reports.export`; headmaster adds `finance.approve_refund`.

### What held

| Attack | Command (shape) | Result |
|---|---|---|
| Two concurrent payments, one invoice, different idempotency keys | `record_payment(S, st, 40000, 'cash', rc, '2026-11-15', 'Office', key, inv)` on two connections | second **refused 22023**, final `paid = 0`, `balance = 100000` — no double allocation |
| Webhook replay ×10, same idempotency key | same call, same `key`, ten times in one transaction | **1** payment id returned, **1** row, **1** receipt; total 10000.00 not 100000.00 |
| Payment into a VOIDED invoice (invoice arg given) | `record_payment(...inv)` after `void_invoice` | refused **22023** |
| Payment into a voided invoice by omitting the invoice arg | `record_payment(S, st, 10000, 'cash', rc, '2026-11-15', 'Office', key)` | accepted as an **unallocated receipt**, allocations to the voided invoice = **0** — correct: nothing reached the void |
| Reverse an already-reversed payment | `reverse_payment` twice | refused **22023 "Payment is already reversed"** |
| Two concurrent reversals of one payment | two connections, `reverse_payment` | one waits on the row, the other returns 22023; reversal rows = **1** |
| Zero amount | `record_payment(..., 0, ...)` | refused 22023 |
| Negative amount | `record_payment(..., -5000, ...)` | refused 22023 |
| Exact half / three decimals (50.005) | `record_payment(..., 50.005, ...)` | refused 22023 "at most 2 decimals" |
| Smallest unit 0.01 | `record_payment(..., 0.01, ...)` | accepted |
| Overflow 99999999999999.99 and 1e20 | `record_payment(...)` | refused **22003 numeric field overflow** — the transaction aborts rather than storing a rounded figure |
| Closed period bypassed by session timezone | `set local timezone = 'Pacific/Kiritimati'` then `money_period_is_closed` and a September payment | guard still `closed`, payment refused **22023** — the guard uses the school's zone, not the session's |
| Bursar calls `reverse_payment` directly (privilege escalation) | `reverse_payment` as an accountant-only actor | refused **42501 Permission denied** — the refund permission is enforced inside the function, not only in the UI |
| Expense: approve the same pending expense twice | `decide_expense(exp,'approved','...')` twice | second refused **55000 "Only a pending expense can be decided"** |
| Expense: approve your own spend | same human records and approves | refused **42501 "You cannot decide an expense you recorded yourself"** |

### Findings

**S2-C1-01 (Medium) — the Void button is offered on a fully refunded invoice and always fails.**

`invoice_balances.paid_amount` counts only `confirmed` payments, so a fully refunded invoice reads
`paid_amount = 0`. The invoice page shows Void whenever `paid_amount === 0`
(`src/app/(app)/finance/invoices/[id]/page.tsx:37`), but `void_invoice` refuses on *any* allocation,
reversed ones included. Measured:

```js
// as the bursar: pay 60,000 in full, commit, then the headmaster refunds it
select public.record_payment(S, st, 60000, 'cash', 'RC-F', '2026-11-15', 'Office', 'f-key-pad8', inv);
select public.reverse_payment(S, pid, 'refund', 'parent withdrew, refund the fees', 'MPESA-F-1');
// what invoiceDetail() returns for the page:
{ paid_amount: '0', balance: '60000.00', payment_status: 'overdue', status: 'issued' }
// payment history the page lists: [{ amount: '60000.00', status: 'reversed' }]
// the page's own condition:
Number(paid_amount) === 0            -> true  (button rendered)
// the click:
select public.void_invoice(S, inv, 'raised in error, please void')  -> 22023
```

The button is rendered from one predicate and the server refuses on another, so the user is shown an
affordance that cannot succeed and gets a message telling them to do the thing they already did. The
other three cases agree (untouched, credited-to-zero and fully-paid invoices all behave), so this is
specific to refunded history.

**S2-C1-02 (Low, recorded for the owner) — separation of duties holds for expenses but not for payments.**

A human who records a payment and also holds `finance.approve_refund` can reverse their own payment;
the database does not object. The same human is explicitly stopped from deciding their own expense.
Measured:

```js
// actor holds finance.record_payment + finance.approve_refund
select public.record_payment(...);            // they record it
select public.reverse_payment(S, own, 'reversal', 'I recorded this wrongly myself', null);
// -> ACCEPTED
// contrast, same human:
select public.decide_expense(exp, 'approved', 'I approve my own');
// -> 42501 You cannot decide an expense you recorded yourself
```

Not patched this cycle: it is a policy decision (is reversing your own entry the same power as approving
a refund?), and in the seeded matrix the two permissions are held by different roles by default. It is
recorded so the owner can decide, and the current behaviour is now on the record rather than assumed.

### Cycle 1 result

**2 findings (1 Medium, 1 Low). Not clean.**


---

## Cycle 2 — the queue that holds real money

Cycle 1's S2-C1-02 recorded that payments lack the separation of duties that expenses have. Following
that thread into where money *leaves* the books turned up something worse than the thread itself.

### Findings

**S2-C2-01 (Medium) — `create_gateway_order` guards a single order, not the invoice's live total.**

The ceiling is checked against the invoice's whole outstanding balance on every call
(`if v_outstanding < p_amount then raise`), and the "one open order" rule only looks at the *same
invoice*. So a parent can hold several live checkouts for one invoice whose sum exceeds what is owed,
and for a pupil with two invoices they can hold one per invoice **plus** a whole-pupil checkout.

```js
// two invoices for one pupil: 30,000 and 20,000
create_gateway_order(S, st, inv1, 30000, ...);   // pending, 30,000
create_gateway_order(S, st, inv2, 20000, ...);   // pending, 20,000
create_gateway_order(S, st, null, 50000, ...);   // pending, 50,000  <-- pupil owes 50,000
// live orders: 3 totalling 100,000.00
```

Money is not lost — `settle_verified_gateway_order` refuses an amount above the balance and parks a
charge that arrives against a superseded order as `unmatched_payments` with reason `over_payment`,
which is exactly the queue S2-C2-02 is about. But the same fee can be collected twice through two live
checkouts, and the only thing standing between the parent's money and a manual credit is a review queue.
**Not fixed in this cycle**: the fix is a product decision (expire the invoice's other pending orders
when a new one is minted, or count them in the ceiling), and it must not break whole-pupil checkout.
Recorded with the measurement so the decision is made deliberately.

**S2-C2-02 (High) — `dismissed` let the bursar write off money the headmaster alone can return.**

`resolve_unmatched_payment` gates `refund_required` behind a verified provider amount (and
`complete_unmatched_refund` behind `finance.approve_refund`) and gates `applied` behind a real confirmed
payment that matches the provider's evidence. `dismissed` — which writes real money off the books —
required only `finance.record_payment`:

```js
// as the accountant: finance.record_payment, deliberately NOT finance.approve_refund
select public.resolve_unmatched_payment(u, 'dismissed', 'wrote it off at the desk');
// -> {"status":"dismissed"}
// and then, as the headmaster:
select public.resolve_unmatched_payment(u, 'refund_required', 'return it to the parent');
// -> 55000 Already resolved
```

One button, held by the desk that takes the cash, erased a provider-confirmed surplus permanently.
**Fixed**: `dismissed` now requires `finance.approve_refund`, the same permission that signs a refund.
The body is the live definition with one guard added, nothing else touched. Sabotaged by deleting the
guard: S2C2D-1 reddens, everything else stays green.

Not added, deliberately: a self-approval block here. A single-bursar school must still clear its own
queue, and the `reversal` kind of `reverse_payment` (money recorded in error, no cash moved) genuinely
belongs to the record_payment holder.

### Also tested in cycle 2, and held

| Attack | Result |
|---|---|
| Fractional online amount (1500.50) | refused 22023 before an order is minted |
| Order above the invoice's outstanding balance | refused 22023 "exceeds the outstanding balance" |
| Order against another pupil's invoice | refused P0002 |
| Order against a VOIDED invoice | refused P0002 |
| Replay the same order request | `{"reused":true, same order_id}` — idempotent, no second order |
| Different amount on the same invoice | first order expired `superseded_by_new_order_for_<amount>` with a gateway event, charge routed to over_payment |
| Order with a phone number missing `+` | refused by `gateway_orders_buyer_phone_check` — fails closed |

### Cycle 2 result

**2 findings (1 Medium, 1 High). The High is fixed and sabotage-verified; the Medium is recorded for a
product decision. Not clean.**

---

## Cycle 3 — the cron dispatcher, and two hypotheses that died

Cycle 3 went at the dispatcher (`/api/cron/dispatch`), which had never been exercised as a running
server rather than as source. Everything below ran against a real production build (`next start`) on a
disposable database, with a real 40-character `CRON_SECRET`.

### Findings

None.

### Hypotheses raised and killed by measurement

**H1 — the dispatcher forwards `CRON_SECRET` to a host derived from the request.** It calls
`run(job, req.nextUrl.origin, process.env.CRON_SECRET!)` and sends `Authorization: Bearer <secret>` to
that origin. If the request's Host were attacker-chosen, a forged header would redirect the secret.

```bash
# stand-in on :8199 recording every request it receives
curl -X POST -H "Host: 127.0.0.1:8199" -H "Authorization: Bearer <secret>" \
  http://127.0.0.1:3099/api/cron/dispatch          # -> 502, jobs dispatched
curl -X POST -H "X-Forwarded-Host: 127.0.0.1:8199" -H "Authorization: Bearer <secret>" \
  http://127.0.0.1:3099/api/cron/dispatch          # -> 502, jobs dispatched
```

The stand-in received **no request at all** under either header, so `nextUrl.origin` is not derived from
the attacker-controlled Host on this build and the secret is not redirected. The residual risk is real
but latent: the target host is still chosen from the incoming request rather than configured, so a proxy
configuration that trusts `X-Forwarded-Host` would make it exploitable. Recorded as a hardening item, not
a finding.

**H2 — an unreachable bucket strands the cleanup lease.** The route acquires a lease and opens a run row;
if the R2 listing fails after that, every later run would answer `cleanup-already-running`.

```js
// configured-but-unreachable storage: a plausible rotated-credential misconfiguration
process.env.R2_ENDPOINT = "http://127.0.0.1:9";
await executeCleanup(deps, true, 24);   // -> throws ECONNREFUSED
// instrumented the dependencies:
// acquireLease calls: 0 | startRun calls: 0
```

The storage listing happens **before** the lease is taken, so the failure leaves nothing behind.

### Also confirmed by running the real endpoint

| Check | Result |
|---|---|
| `POST /api/cron/dispatch` with the real secret | 200/502 with an outcome per job; retention ran `ok` |
| Wrong or short secret | refused (the 32-character floor from S5-14 is enforced) |
| A forged `Host` / `X-Forwarded-Host` | does not change where the secret is sent |
| `r2-cleanup` with no storage configured | **500 "Cleanup failed"**, and the run is not recorded anywhere |

That last row is the one thing worth a follow-up: in a deployment that has never had R2 credentials, the
scheduled cleanup fails every time and the only trace is a log line. That is a **monitoring** gap rather
than a financial one, it is already on the standing "not verified" list (R2 durability, no log sink), and
it cannot corrupt money. Recorded here so it is not lost.

### Cycle 3 result

**0 findings. Clean cycle 1 of 2.**


---

## Cycle 4 — platform money, the last untouched surface

`record_platform_payment` and `settle_verified_platform_order` had never been attacked. Both were
exercised as real actors: a `platform_admins` row holder and a school's own administrator, on real
`platform_subscription_invoices`.

| Attack | Result |
|---|---|
| The school's own admin records a platform payment | refused **42501** "Only a platform administrator can record manual platform payments" |
| Under-payment 49,999 on a 50,000 invoice | refused **22023 Amount mismatch** |
| Over-payment 50,001 on a 50,000 invoice | refused **22023 Amount mismatch** |
| Zero amount | refused 22023 |
| `mobile_money` through the manual path | refused **22023** "Mobile money settles through the verified path" — the manual route cannot fake a provider settlement |
| Replay the same idempotency key, same amount, **different provider reference** | returns the **same payment id**; payments on file = 1; invoice `paid` |
| Replay the same key with a **different amount** | refused 22023 (key collision) |
| Exact amount, first call | accepted; invoice moves to `paid` with `paid_at` |

The replay row deserves a note, because I first read it as a duplicate: the function's idempotency check
compares `school_id, invoice_id, amount, method` and returns the existing id, deliberately not treating a
different `provider_reference` as a new payment. `count(*) = 1` proves it, so it is a documented
normalisation rather than a double-credit.

### Cycle 4 result

**0 findings. Clean cycle 2 of 2.**

---

## Status: Section 2 deep audit CLOSED

Four cycles, five findings, every fix sabotage-verified:

| ID | Severity | Cycle | Finding | State |
|---|---|---|---|---|
| S2-C1-01 | Medium | 1 | The Void button was offered on a fully refunded invoice and always failed | **fixed**, sabotage-verified both halves |
| S2-C1-02 | Low | 1 | Expenses block self-approval; payments let a recorder with `approve_refund` reverse their own entry | recorded for the owner |
| S2-C2-01 | Medium | 2 | `create_gateway_order` caps each order but not the invoice's live total: three live checkouts, 100,000 against 50,000 owed | recorded, needs a product decision |
| S2-C2-02 | **High** | 2 | `dismissed` let `finance.record_payment` write off a provider-confirmed surplus, permanently, with the headmaster then locked out | **fixed**, sabotage-verified |
| — | — | 3 | Dispatcher Host-redirect and stranded-lease hypotheses both killed by measurement | no finding |

Gate at close: `tsc`, `eslint`, `check:rls`, `build` clean; `npm test` **504/0**; `npm run test:db`
**846/0** (cycles 1–2 fixes plus the five new tests in place).

**Two consecutive clean cycles (3 and 4) with zero new Critical, High or Medium findings.**

### Standing items this audit did NOT close

- **S2-C2-01** (live-checkout overbooking) — **decided and fixed, see below**.
- **S2-C1-02** (self-reversal) — **decided and fixed, see below**.
- The dispatcher's target host is inferred from the request rather than configured (hardening).
- `r2-cleanup` answers 500 every run when no storage is configured, with no run row (monitoring).
- Everything on the earlier "not verified" list: live Beem/SMTP/AzamPay calls, real R2 durability, Neon
  restore, production-scale timing.

---

## The owner's two decisions, and what implementing them changed

Both open items were put to the owner, decided, and implemented in one migration,
`db/migrations/20261203000142_owner_decisions_s2_gateway_and_refunds.sql`. Both fixes
rewrite the whole function body from the live definition; nothing else in either
function was retyped.

### S2-C2-01 — one live payment request per debt

**Owner's words:** return an existing `pending`/`processing` order instead of creating
a duplicate; a school should never generate multiple payment links for the same debt.

**What the fix does.** `create_gateway_order` takes an advisory lock on the pupil (and
on the invoice, when one was given), then looks for *any* live checkout that covers the
debt — the invoice's own order, or the pupil's whole-balance order. If one exists it is
returned with `reused = true`, and nothing is expired. The reply now also carries
`scope` (`invoice` | `pupil`), `amount` (of the order actually returned),
`requested_amount`, and `different_amount`.

**Measured before:** three live checkouts totalling 100,000 against 50,000 owed on one
invoice; a 30,000 invoice link and a 50,000 whole-pupil link both live against the same
50,000. **Measured after:** one live checkout for the pupil, 30,000 — the invoice link
is returned to the whole-pupil request and the whole-pupil link is returned to a later
per-invoice request.

**Consequence worth naming.** Asking for 40,000 while a 30,000 link is open no longer
gets you a 40,000 link. The server action
(`finance/payments/online/actions.ts`) therefore refuses with a new message,
`err.gatewayOrderOpen`, instead of quietly showing a link for a different amount —
before this, the action would have opened a checkout at the returned order's amount.

**Two defects found while implementing, both fixed:**
- The pupil guard only ran for whole-pupil requests, so a whole-pupil link was invisible
  to a later per-invoice call. The regression test caught it; the lookup is now one
  query serving both cases.
- `order by initiated_at desc` alone is not deterministic inside one transaction, where
  every row shares `now()`. The wrong order came back. Tie-broken on `order_id`.

### S2-C1-02 — separation of duties on refunds

**Owner's words:** the same rule expenses have; nobody refunds a payment they recorded
themselves, unless they are the `school_owner`.

**What the fix does.** `reverse_payment` refuses `kind = 'refund'` with `42501` when
`payments.recorded_by = auth.uid()` and the caller does not hold `school_owner`.
`kind = 'reversal'` (an entry made in error, no money moved) stays available to the
recorder, which is the distinction the UI already draws between "Refund to payer" and
"Reversal".

**Measured (four cases, all now correct):** recorder with `approve_refund` refunding
their own payment → refused; `school_owner` refunding their own → allowed; a second
person refunding somebody else's → allowed; recorder reversing their own entry → allowed.

### Regression tests

| Test | Covers | Sabotage (what went red) |
|---|---|---|
| `tests/db/section2-money-integrity.test.mjs` — "a different amount still returns the open order" | reuse whatever the amount, `scope`, `amount`/`requested_amount`, nothing expired, the link still settles | supersede restored → 3 red |
| same file — "a whole-pupil link does not stack on top of an invoice link" | both directions, one live checkout, never above the debt | pupil-scope clause dropped → 1 red, exactly this test |
| `tests/db/section2-refund-separation-of-duties.test.mjs` (5 tests) | self-refund refused; owner exempt; another approver allowed; reversal still allowed; the rule is expressed in the function | refusal removed → 2 red |

### Gate after these changes

`tsc`, `eslint` clean; `npm test` **503/0** (1 skipped) — the only baseline that moved
is the dictionary-size assertion in `section6-cycle2-i18n.test.mjs`, raised from 1046 to
1047 for `err.gatewayOrderOpen`, which the test asks you to do deliberately.
`npm run test:db` **852/0**, `check:rls` passed, `build` clean. This commit is the Section 5 baseline.

Two tests outside the new ones had to change, both because the owner's rule made their
fixtures illegal rather than because the product broke: `online-payments.test.mjs` opened
a second checkout against the same debt in four places (now one invoice per case), and
`section6-cycle19-export-totals.test.mjs` had a user approve their own refund (now a
second finance user does). A third, `section4-upload-abuse.test.mjs`, needed the
`UPLOAD_INTENT_SECRET` the gate environment was not setting — environment, not product.
