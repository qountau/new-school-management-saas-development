# Platform payment reconciliation

AzamPay MNO checkout is treated as **polling-only**: settlement is completed by a server worker after independent provider verification, never by a browser redirect or an unverified callback.

## Effective schedule

The repository keeps only a **daily** safety invocation in `vercel.json` (`0 1 * * *`), compatible with the previously reported Hobby-plan constraint. Current Vercel plan/settings were not independently reverified. Daily execution is not frequent enough for payment reconciliation and is not represented as such.

The supported high-frequency scheduler is `.github/workflows/reconcile-payments.yml`:

- GitHub Actions schedule: every 5 minutes (`*/5 * * * *`), plus manual dispatch.
- Endpoint: `GET /api/cron/platform-sync`.
- Authentication: `Authorization: Bearer <CRON_SECRET>`.
- Required GitHub Actions secrets: `RECONCILIATION_APP_URL` (HTTPS Preview/production URL selected by the owner) and `CRON_SECRET` (same value configured on that deployment).
- Concurrency group prevents overlapping workflow jobs; the database also uses leases and `FOR UPDATE SKIP LOCKED`.
- The workflow fails on HTTP errors or a nonzero worker `errors` count.

GitHub scheduled workflows run only from the default branch and can be delayed by the platform. As of the refreshed 2026-12-02 baseline, the workflow has **no visible manual or scheduled runs**; the integration cannot list secret names (`403`). The owner must configure the two secrets, enable scheduled Actions, manually dispatch once in the approved sandbox/Preview environment, then observe repeated five-minute runs and configure failure/missing-run notifications before enabling platform payments. If an infrastructure scheduler with a stronger SLA is adopted later, it can call the same authenticated/idempotent endpoint every 1–2 minutes.

## Worker behavior

| Property | Implementation |
|---|---|
| Bounded frequency | Each order has `next_check_at`; backoff is 30 s → 1 m → 2 m → 5 m → 15 m (`platform_next_check_delay`). A five-minute external schedule is the current lower bound in practice. |
| Retry policy | Provider errors reschedule with backoff; an outage does not expire an order before *window + 2 h*. |
| Rate limiting | At most `RECONCILE_MAX_ORDERS` (default 40) provider calls per run, at least 250 ms apart, with a 45 s budget. |
| Fair processing | `claim_platform_orders_for_reconciliation`: `FOR UPDATE SKIP LOCKED`, per-school cap (`RECONCILE_PER_SCHOOL`, default 3), oldest due first. |
| Crash safety | 90-second database lease; interrupted work becomes claimable again. |
| Payment window | Orders live 30 minutes. They close only after the provider reports unpaid; tail checks continue for 24 hours so a late success enters `unmatched_payments`. |
| Visibility | `platform_pending_payments`, status API reconciliation fields, checkout UI, database events, and GitHub Actions run history. |

## Runbook

1. Keep `platform_payments_enabled=off` until AzamPay sandbox verification, currency reporting, and the scheduled worker are proven.
2. Review pending work: `select * from platform_pending_payments order by initiated_at;`.
3. Inspect `last_check_error` without copying provider payloads into tickets or chat.
4. After a provider outage, manually dispatch **Reconcile platform payments** or call the endpoint once with the bearer secret.
5. Review `unmatched_payments where status='pending_review'` under the documented late-payment policy.
6. Alert on failed or missing scheduled runs; the daily Vercel invocation is only a fallback, not the operational SLA.
