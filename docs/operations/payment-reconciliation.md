# Platform payment reconciliation (P1-5)

MNO checkout has **no callback**, so settlement is completed by a server worker, never by the browser.

| Property | Implementation |
|---|---|
| Worker | `GET /api/cron/platform-sync` (bearer `CRON_SECRET`), every 2 minutes (`vercel.json`, Vercel Pro) or every 5 minutes via `.github/workflows/reconcile-payments.yml` (Hobby). |
| Bounded frequency | Each order has `next_check_at`; schedule 30s ×3 → 1m ×3 → 2m ×4 → 5m ×5 → 15m (`platform_next_check_delay`). |
| Retry policy | Provider errors reschedule with the same backoff; an outage never expires an order before *window + 2h*. |
| Rate limiting | ≤ `RECONCILE_MAX_ORDERS` (40) provider calls per run, ≥ 250 ms apart, 45 s budget; browser polls are gated to one provider call / 8 s / order. |
| Fair processing | `claim_platform_orders_for_reconciliation`: `FOR UPDATE SKIP LOCKED`, round-robin per school (`RECONCILE_PER_SCHOOL`=3), oldest due first. |
| Crash safety | 90-second lease; an interrupted run's orders become due again. |
| Window | Orders live 30 min. They close only after the **provider** says "not paid"; checks continue 24 h so a late success lands in `unmatched_payments` (see `docs/finance/LATE_PAYMENT_POLICY.md`). |
| Visibility | `platform_pending_payments` view, status API fields `reconciling / next_check_at / check_attempts`, and the checkout panel (survives reloads). |

## Runbook
* Pending too long: `select * from platform_pending_payments order by initiated_at;` check `last_check_error`.
* Provider outage: nothing to do – orders retry; after recovery run the worker once manually: `curl -H "Authorization: Bearer $CRON_SECRET" $APP/api/cron/platform-sync`.
* Review queue: `select * from unmatched_payments where status='pending_review';` then resolve per the policy document.
* Keep `platform_payments_enabled = off` until the sandbox AzamPay end-to-end test (including a **currency field in the status response**) has passed.
