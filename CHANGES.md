# ShuleDesk — payment & fee-engine fixes (P1-5 … P1-14 + settlement contract)

Apply on top of `qountau/new-school-management-saas-development` (copy this tree over the repo root):

```bash
unzip shuledesk-fixes.zip -d /path/to/repo      # overwrites changed files, adds new ones
npm run migrate                                 # local;  on Supabase: supabase db push  (adds 000012, 000013, 000014)
npm test && npm run test:db                     # 129 unit + 149 database tests
```
Set `CRON_SECRET`, `PLATFORM_AZAMPAY_*`, `DB_APP_ROLE`. **Keep `platform_payments_enabled = off`** until the AzamPay sandbox end-to-end run passes.

## What each item became
| Item | Fix | Proof |
|---|---|---|
| P0 settlement contract | `000012`: token gains currency/consumed_at, domain+order binding, issue-time validation, no direct table grants; platform settlement rewritten; platform order tables closed to member writes | `tests/db/platform-settlement.test.mjs` (34) |
| P1-5 reconciliation | `000014` queue (backoff, lease, SKIP LOCKED, per-school fairness) + `lib/payments/platform-settlement.ts` shared by cron/poll/webhook; cron every 2 min (+ GitHub Actions fallback); browser cooldown; pending-payment recovery UI | settlement tests + `tests/unit/platform-reconcile.test.mjs` |
| P1-6 renewal cycle | `school_subscriptions.billing_cycle` persisted; renewals use it; renews_on = period_end + 1 | monthly/quarterly/annual tests |
| P1-7 invoice numbers | `platform_invoice_seq` | sequence + concurrency tests |
| P1-8 late payments | Policy B: review queue (`unmatched_payments`), DB trigger, UI, docs | school + platform tests |
| P1-9 discounts | all 5 kinds computed; eligibility register; bad configs rejected | `fee-engine.test.mjs` |
| P1-10 late fees | `late_fee_applications` UNIQUE(invoice, rule, period); `/api/cron/late-fees` | 30-day daily-run simulations |
| P1-11 sibling rank | distinct siblings | multi-guardian tests |
| P1-12 billing cycles | `fee_item_charges` ledger; per-run invoices | annual/term/monthly/one-time/custom tests |
| P1-13 parity | one SQL function behind preview + invoicing; TS mirror in `src/lib/fees` | line-by-line parity tests |
| P1-14 installments | created during invoice generation; exact-sum constraint; `/finance/installments` screens; waterfall status view | rounding/due-date/partial-payment tests |

Extra defects found and fixed while testing: `platform_payments_enabled` row never existed; school-fee staff
cancellation did an UPDATE the app role cannot perform (now `cancel_gateway_order()`); `record_platform_payment`
let any school member self-record a manual payment (now platform admin only); legacy one-invoice-per-term index
blocked recurring billing; `renews_on` was set to `period_end` (overlap) in later migrations.

## NOT done in this delivery (needs your credentials/infrastructure — see your audit sections C, D, 8, 10)
Supabase Auth/MFA/email provider, R2 verification, CSP nonces, monitoring, e2e browser tests, backup-restore and
incident runbooks, storage reconciliation, credential rotation. Nothing here changes their current behaviour.
