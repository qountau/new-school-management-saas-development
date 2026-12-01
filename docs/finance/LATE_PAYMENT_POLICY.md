# Late-payment policy (P1-8) — one rule, enforced everywhere

**Decision:** a genuine successful provider charge that arrives for an order that is already
**cancelled, expired or failed** is **neither settled automatically nor discarded**. It enters the
**unmatched-payment review queue** (`public.unmatched_payments`, status `pending_review`) and staff decide.

Why: the staff cancellation (and the 30-minute window) mean the invoice may already have been paid by
another channel; settling blindly could overpay or renew a subscription nobody intended, while discarding
would lose real money. Review is the only option that is safe in both cases.

| Layer | How it agrees |
|---|---|
| Database | `settle_verified_gateway_order` / `settle_verified_platform_order` route closed orders to `record_unmatched_payment`. Trigger `guard_closed_order_status` makes `cancelled/expired/failed → paid/pending/processing` impossible. |
| Code comments | `online/actions.ts` (cancel action), `lib/payments/webhook.ts`, `lib/payments/platform-settlement.ts` state this policy. |
| Customer UI | `platform-payment-checkout.tsx` shows *Payment received — under review, do not pay again* (and the applied / refund / dismissed outcomes). |
| Tests | `tests/db/platform-settlement.test.mjs` (platform) and `tests/db/online-payments.test.mjs` (school fees). |

Related triggers for the same queue: provider amount ≠ order amount, provider currency missing/different,
and an invoice that is no longer open when the money arrives.

## Resolution
* **School fees** – finance staff (`finance.record_payment`) record the payment through the normal
  payments screen, then `resolve_unmatched_payment(id,'applied',note,payment_id)`; or `refund_required` / `dismissed`.
* **Platform subscriptions** – platform admin: `apply_unmatched_platform_payment(id,note)` (pays the invoice,
  issues a receipt, renews from period end + 1 day) or `resolve_unmatched_payment(...,'refund_required'|'dismissed')`.
  If the invoice is no longer open, applying is refused and the only outcomes are refund/dismiss.

The reconciliation worker keeps checking closed orders for 24 hours, so a late approval is detected even if
nobody is looking at the page.
