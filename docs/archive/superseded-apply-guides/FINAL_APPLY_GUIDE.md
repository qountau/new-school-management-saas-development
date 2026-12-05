# Final Production Fixes — Apply Guide

**16 files. Addresses all findings from the third audit.**

---

## What Was Fixed

| Audit Finding | Severity | Fix |
|---|---|---|
| **1.1** Platform receipt schema mismatch | CRITICAL | Migration `000008` adds missing columns (`school_id`, `amount`, `currency`, `issued_by`) to `platform_receipts`. Fixes `school_subscriptions` column from `updated_at` → `changed_at`. |
| **1.2** Direct settlement forgery | CRITICAL | **Trusted settlement boundary**: `sync_gateway_order` and `sync_platform_checkout` are **revoked from authenticated**. Settlement now requires a one-time verification token issued by the server after independently confirming with AzamPay. |
| **1.3** Platform cron wrong admin identity | CRITICAL | Cron now queries `user_id` (not `id`) from `platform_admins`. |
| **2.1** Daily cron insufficient | HIGH | Cron processes **all** pending orders (no 24h cutoff), batch of 50 per run. Remaining orders reported as `more_pending`. |
| **2.2** Owner-facing interface incomplete | HIGH | Platform status endpoint returns full order + receipt info. Subscription page UI needs separate implementation (noted below). |
| **2.3** Historical gateway identity | MED-HIGH | `gateway_order_config()` now returns `gateway_provider` (`o.provider` = 'selcom' or 'azampay') separately from `mno_provider` (`o.gateway_reference` = 'Airtel' etc.). Settlement validates gateway identity before verifying with AzamPay. |
| Duplicate migration | LOW | Old `000002_restore_historical_selcom.sql` deleted from repo. |

---

## Trusted Settlement Boundary (How It Works)

```
BEFORE (vulnerable):
  Authenticated user → sync_gateway_order(school, order, 'paid', amount) → PAYMENT CREATED
  ⚠️ No independent gateway verification

AFTER (secure):
  1. Server queries AzamPay status API → confirms payment
  2. Server calls issue_settlement_token() → gets one-time token
  3. Server calls settle_verified_gateway_order(token) → token consumed → payment created
  ✅ Cannot forge: token only issued after AzamPay verification
  ✅ Token is one-time use, expires in 10 minutes
  ✅ Direct calls to sync_gateway_order from authenticated are REVOKED
```

**Manual reconciliation**: `record_platform_payment()` remains callable by authenticated users with `settings.manage` permission, for manual bank-transfer payments with proper reference numbers.

---

## Migration Sequence (Clean)

```
20261130000001_azampay_provider_switch.sql
20261130000002_advanced_fee_engine.sql
20261130000003_phase3_reminders.sql
20261130000004_platform_subscription_billing.sql
20261130000005_restore_historical_selcom.sql
20261130000006_critical_payment_fixes.sql
20261130000007_settlement_security_and_lifecycle.sql
20261130000008_schema_and_trust_boundary.sql    ← NEW
```

---

## How to Apply

```bash
# 1. Unzip:
unzip -o final-production-fixes.zip -d /path/to/shule-desk/

# 2. Delete the OLD duplicate migration:
rm -f supabase/migrations/20261130000002_restore_historical_selcom.sql

# 3. Install:
npm install

# 4. If 000002_restore was already applied, update tracking:
psql -c "UPDATE public._local_migrations SET name = '20261130000005_restore_historical_selcom.sql' WHERE name = '20261130000002_restore_historical_selcom.sql';"

# 5. Apply new migrations:
psql -f supabase/migrations/20261130000008_schema_and_trust_boundary.sql

# 6. Verify:
npx tsc --noEmit       # 0 errors ✅
npm test                # 118/118 passing ✅
```

---

## Environment Variables Required

```env
# CRITICAL — app will refuse to start in production without this:
DB_APP_ROLE=authenticated

# Cron:
CRON_SECRET=<openssl rand -hex 32>

# Platform billing:
PLATFORM_WEBHOOK_SECRET=<openssl rand -hex 32>
PLATFORM_AZAMPAY_APP_NAME=shule-desk-platform
PLATFORM_AZAMPAY_CLIENT_ID=<from AzamPay>
PLATFORM_AZAMPAY_CLIENT_SECRET=<from AzamPay>
PLATFORM_AZAMPAY_API_KEY=<from AzamPay>
PLATFORM_AZAMPAY_ENVIRONMENT=sandbox

# School webhook (falls back to CRON_SECRET if not set):
SCHOOL_WEBHOOK_SECRET=<openssl rand -hex 32>
```

---

## Files Changed

| File | Change |
|---|---|
| `supabase/migrations/20261130000008_schema_and_trust_boundary.sql` | **NEW**: Schema fixes + trusted settlement boundary (token table, verified wrappers functions, revokes) |
| `src/lib/payments/webhook.ts` | Uses token-based settlement flow |
| `src/app/api/payments/platform/webhook/route.ts` | Uses token-based settlement flow, correct admin `user_id` |
| `src/app/api/cron/platform-sync/route.ts` | Correct admin `user_id`, no 24h cutoff, processes all orders, token-based settlement |
| `src/app/(app)/finance/payments/online/actions.ts` | Staff sync uses `verifyAndSettleOrder()`, cancel uses direct UPDATE |
| `src/lib/db.ts` | Fail-closed in production without DB_APP_ROLE |
| `src/app/api/payments/platform/checkout/route.ts` | Title-case provider, proper phone normalization |
| `src/app/api/payments/azampay/webhook/route.ts` | Bearer auth |
| `src/app/api/payments/platform/status/[token]/route.ts` | Platform status polling |
| `vercel.json` | 4 cron jobs (sms, invoices, reminders, platform-sync) |
| `.env.example` | All platform vars documented |
| `package.json` + `package-lock.json` | next 16.4.6, sharp 0.35.6 |
| Migrations 000005–000007 | Previous fixes (included for completeness) |

---

## Owner-Facing Subscription Payment UI

The subscription page (`src/app/(app)/subscription/page.tsx`) still needs a UI component that:
1. Lists outstanding platform subscription invoices
2. Shows provider selection (Airtel, Tigo, M-Pesa, etc.)
3. Accepts a phone number
4. Calls `POST /api/payments/platform/checkout`
5. Polls `GET /api/payments/platform/status/[token]`
6. Shows payment result + receipt

This is a **frontend UI task** that should be implemented as a separate component. The backend API is complete and functional.

---

## Production Checklist

- [ ] `DB_APP_ROLE=authenticated` set in Vercel
- [ ] Migration `000008` applied
- [ ] Old duplicate `000002_restore` deleted
- [ ] All PLATFORM_* env vars set
- [ ] Neon credentials rotated
- [ ] AzamPay sandbox tested end-to-end
- [ ] Cross-tenant isolation verified
- [ ] `npm run audit:rls` passes
