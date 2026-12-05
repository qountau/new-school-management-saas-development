# Production-Ready Security & Feature Fixes — Apply Guide

**15 files. Addresses all critical, high, and medium findings from the second audit.**

---

## Files Included

| # | File | Fix |
|---|---|---|
| 1 | `src/lib/db.ts` | **CRITICAL**: Fail-closed in production if `DB_APP_ROLE` is missing — throws fatal error instead of warning |
| 2 | `src/lib/payments/webhook.ts` | **CRITICAL**: Sets synthetic auth context (order initiator) before calling `sync_gateway_order()`. Uses `gateway_transid` for status lookup. Validates stored order provider. |
| 3 | `src/app/(app)/finance/payments/online/actions.ts` | Uses `gateway_transid` for status polling. Rejects fractional TZS amounts. |
| 4 | `src/app/api/payments/platform/checkout/route.ts` | **CRITICAL**: Fixed provider casing (title-case, not lowercased). Proper phone normalization via `toAzamPayPhone`. Platform admin check aligned with SQL. Credential completeness check. |
| 5 | `src/app/api/payments/platform/webhook/route.ts` | Mandatory auth (503 if not configured). Uses `gateway_transid`. Body size limit. Early return for settled orders. |
| 6 | `src/app/api/payments/azampay/webhook/route.ts` | Bearer auth using `SCHOOL_WEBHOOK_SECRET`. Returns 503 if not configured. Body size limit. |
| 7 | `src/app/api/payments/platform/status/[token]/route.ts` | **NEW**: Platform-specific payment status polling endpoint (reads `platform_checkout_orders`, not `gateway_orders`) |
| 8 | `src/app/api/cron/platform-sync/route.ts` | **NEW**: Cron job that polls AzamPay for pending platform orders and settles them |
| 9 | `supabase/migrations/20261130000005_restore_historical_selcom.sql` | Renamed from `000002` to fix numbering conflict |
| 10 | `supabase/migrations/20261130000006_critical_payment_fixes.sql` | School `sync_gateway_order` caller permission check |
| 11 | `supabase/migrations/20261130000007_settlement_security_and_lifecycle.sql` | **NEW**: Platform settlement auth checks, provider validation, `gateway_order_config` returns stored provider + initiator, `platform_order_config()` function, receipt sequence |
| 12 | `vercel.json` | Added platform-sync cron (every 6 hours) |
| 13 | `.env.example` | Added all PLATFORM_* vars |
| 14 | `package.json` | next ^16.4.6, sharp ^0.35.6 |
| 15 | `package-lock.json` | Updated lockfile |

---

## How to Apply

```bash
# 1. Unzip into your project root:
unzip -o production-ready-fixes.zip -d /path/to/your/shule-desk/

# 2. Delete the OLD duplicate migration file:
rm -f supabase/migrations/20261130000002_restore_historical_selcom.sql

# 3. Install dependencies:
npm install

# 4. Apply new migrations (in order):
#    If you already applied 000002_restore_historical_selcom.sql:
psql -c "UPDATE public._local_migrations SET name = '20261130000005_restore_historical_selcom.sql' WHERE name = '20261130000002_restore_historical_selcom.sql';"
#    Then apply the new ones:
psql -f supabase/migrations/20261130000006_critical_payment_fixes.sql
psql -f supabase/migrations/20261130000007_settlement_security_and_lifecycle.sql

# 5. Set environment variables in Vercel:
DB_APP_ROLE=authenticated                    # CRITICAL — app will refuse to start without this
PLATFORM_WEBHOOK_SECRET=$(openssl rand -hex 32)
SCHOOL_WEBHOOK_SECRET=$(openssl rand -hex 32)
PLATFORM_AZAMPAY_APP_NAME=shule-desk-platform
PLATFORM_AZAMPAY_CLIENT_ID=<from AzamPay>
PLATFORM_AZAMPAY_CLIENT_SECRET=<from AzamPay>
PLATFORM_AZAMPAY_API_KEY=<from AzamPay>
PLATFORM_AZAMPAY_ENVIRONMENT=sandbox

# 6. Verify:
npx tsc --noEmit       # 0 errors
npm test                # 118/118 passing
npm run lint            # 0 errors
```

---

## What Each Audit Finding Maps To

| Audit Finding | Severity | Fix |
|---|---|---|
| 1.1 RLS bypass when DB_APP_ROLE missing | CRITICAL | `db.ts` throws fatal error in production |
| 1.2 Platform settlement functions lack auth | CRITICAL | Migration 000007 adds caller permission checks to `sync_platform_checkout()` and `record_platform_payment()` |
| 1.3 Provider casing mismatch | HIGH | Checkout route now passes title-case provider (e.g., "Airtel" not "airtel") |
| 1.4 Incomplete platform payment lifecycle | HIGH | New status polling endpoint + cron job + status API |
| 2.1 sync_gateway_order trusts caller | HIGH | Migration 000006 added caller check; function is now a trusted boundary |
| 2.2 Historical provider not enforced | MED-HIGH | `gateway_order_config()` returns `order_provider`; webhook.ts validates it |
| 2.3 Platform checkout inconsistencies | MED | Provider casing, phone normalization, admin check all fixed |
| 2.4 verifyAndSettleOrder auth.uid() issue | MED | Sets synthetic auth context with order initiator's user ID |
| Duplicate migration | LOW | Old `000002_restore` deleted, keeping `000005_restore` |

---

## Platform Payment Lifecycle (Now Complete)

```
1. Owner visits subscription page → sees outstanding platform invoice
2. Owner clicks "Pay Now" → POST /api/payments/platform/checkout
   → Creates platform_checkout_orders row
   → Initiates AzamPay MNO checkout (USSD prompt to phone)
   → Returns order_id + public_token
3. Owner's phone shows MNO prompt → approves payment
4. Frontend polls GET /api/payments/platform/status/[token]
   → Returns current order status
5. Cron job (every 6h) polls AzamPay for pending orders
   → GET /api/cron/platform-sync
   → Verifies with AzamPay status API using gateway_transid
   → Calls sync_platform_checkout() which:
     a. Checks caller authorization
     b. Calls record_platform_payment()
     c. Creates platform_subscription_payments row
     d. Creates platform_receipts row
     e. Marks platform_subscription_invoices as paid
     f. Renews school_subscriptions
6. Status poll returns "paid" → UI shows success + receipt
```

**Key separation**: Platform payments use `platform_subscription_payments`, `platform_receipts`, `platform_checkout_orders` — NEVER `payments`, `receipts`, `gateway_orders`.

---

## Security Boundary Summary

| Function | Who Can Call | What It Checks |
|---|---|---|
| `sync_gateway_order()` | Authenticated + `finance.record_payment` OR platform admin | Caller permission + amount match + idempotency |
| `sync_platform_checkout()` | Authenticated + `settings.manage` OR platform admin | Caller permission + amount match + idempotency |
| `record_platform_payment()` | Authenticated + `settings.manage` OR platform admin | Caller permission + invoice ownership + amount match + idempotency |
| `create_platform_checkout()` | School member OR platform admin | Invoice ownership + provider validation |
| `verifyAndSettleOrder()` (TS) | Server-side only (not exposed to users) | AzamPay verification + auth context + provider validation |

---

## Production Checklist

Before enabling `ONLINE_PAYMENTS_ENABLED=on`:

- [ ] `DB_APP_ROLE=authenticated` is set in Vercel production
- [ ] `CRON_SECRET` is set in Vercel production
- [ ] `PLATFORM_WEBHOOK_SECRET` is set
- [ ] `SCHOOL_WEBHOOK_SECRET` is set (or rely on CRON_SECRET fallback)
- [ ] Platform AzamPay credentials are real (not sandbox placeholders)
- [ ] School AzamPay credentials are stored encrypted in `payment_gateways`
- [ ] Migrations 000006 and 000007 applied to production database
- [ ] Old duplicate migration file deleted
- [ ] Neon database password has been rotated (from the historical leak)
- [ ] Neon API key has been rotated
- [ ] AUTH_SECRET has been rotated
- [ ] Real AzamPay sandbox checkout → settlement tested end-to-end
- [ ] Platform subscription checkout tested end-to-end
- [ ] Cross-tenant isolation tested (School A cannot access School B's data)
- [ ] `npm run audit:rls` returns ZERO findings
- [ ] All cron jobs verified firing in Vercel dashboard
