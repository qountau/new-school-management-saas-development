# Security Fixes — Apply Guide

**10 files changed. Copy them into your project root to overwrite the originals.**

---

## Files Included

| File | What Changed |
|---|---|
| `src/app/(app)/finance/payments/online/actions.ts` | **CRITICAL**: (1) Status polling now uses `gateway_transid` (AzamPay's transactionId) instead of internal `order_id` as `pgReferenceId`. (2) Amount validation rejects fractional TZS — only whole numbers allowed. |
| `src/lib/payments/webhook.ts` | **CRITICAL**: `verifyAndSettleOrder()` now uses `gateway_transid` as `pgReferenceId` for status lookups (falls back to `order_id` if not stored). |
| `src/app/api/payments/platform/webhook/route.ts` | Auth is now **mandatory** (503 if secret not set). Uses `gateway_transid` for status lookups. Body size limit (64 KB). Early return for settled orders. |
| `src/app/api/payments/platform/checkout/route.ts` | **Session-based auth**: caller must be authenticated AND have `settings.manage` permission (or be platform admin). UUID validation. Credential completeness check. Audit logging with initiator. |
| `src/app/api/payments/azampay/webhook/route.ts` | **Bearer auth** using `SCHOOL_WEBHOOK_SECRET` (falls back to `CRON_SECRET`). Returns 503 if neither configured. Body size limit (64 KB). |
| `supabase/migrations/20261130000006_critical_payment_fixes.sql` | **CRITICAL MIGRATION**: (1) `sync_gateway_order()` now checks that the **caller** holds `finance.record_payment` — prevents settlement forgery. (2) `gateway_order_config()` now returns `gateway_transid`. (3) Revokes EXECUTE from PUBLIC. |
| `.env.example` | Added `PLATFORM_AZAMPAY_*`, `PLATFORM_WEBHOOK_SECRET`, `SCHOOL_WEBHOOK_SECRET`. |
| `package.json` | `next` → `^16.4.6`, `sharp` → `^0.35.6` (both deps and devDeps). |
| `package-lock.json` | Updated lockfile. |
| `supabase/migrations/20261130000005_restore_historical_selcom.sql` | Renamed from `20261130000002` to resolve numbering conflict. |

---

## How to Apply

```bash
# 1. Unzip into your project root (overwrites existing files):
unzip -o security-fixes.zip -d /path/to/your/shule-desk/

# 2. Delete old migration files that were renamed:
rm -f supabase/migrations/20261130000002_restore_historical_selcom.sql

# 3. Install updated dependencies:
npm install

# 4. Apply the critical payment migration:
#    (This adds the caller permission check to sync_gateway_order)
supabase db push
# or manually:
psql -f supabase/migrations/20261130000006_critical_payment_fixes.sql

# 5. Add new environment variables:
PLATFORM_WEBHOOK_SECRET=$(openssl rand -hex 32)
SCHOOL_WEBHOOK_SECRET=$(openssl rand -hex 32)

# 6. Verify:
npx tsc --noEmit          # 0 errors
npm test                   # 118/118 passing
```

---

## Critical Fixes Explained

### Fix 1: pgReferenceId (Payment Settlement Could Fail)

**Problem**: AzamPay's status API expects `pgReferenceId` to be the **AzamPay transactionId** (returned by checkout), not our internal order ID. The code was passing our `order_id`, which would cause AzamPay to return "not found" — preventing real payments from being settled.

**Fix**: All status lookups now use `gateway_transid` (where AzamPay's transactionId is stored) as `pgReferenceId`. Falls back to `order_id` only if the checkout response didn't return a transactionId.

**Files affected**:
- `src/app/(app)/finance/payments/online/actions.ts` (staff sync action)
- `src/lib/payments/webhook.ts` (verifyAndSettleOrder)
- `src/app/api/payments/platform/webhook/route.ts` (platform webhook)

### Fix 2: Amount Rounding (Settlement Could Fail or Overcharge)

**Problem**: The amount validation accepted fractional TZS (e.g., 25000.50), stored it with 2 decimals, but then sent `Math.round(25000.50) = 25001` to AzamPay. Settlement then checks for exact amount match → mismatch → payment not settled.

**Fix**: Amount validation now rejects non-integer amounts (`Number.isInteger(v)`). TZS has no sub-unit denominations in practice, so this is the correct policy.

### Fix 3: sync_gateway_order Privilege Escalation (CRITICAL SECURITY)

**Problem**: `sync_gateway_order()` was granted EXECUTE to `authenticated` and is `SECURITY DEFINER`. Any authenticated user who knows an order ID and its amount could call it directly to forge a settlement — creating a real payment + receipt without any AzamPay verification.

**Fix**: The function now checks at the top that the **caller** (`auth.uid()`) holds `finance.record_payment` on the school. Platform admins are also allowed. This doesn't break existing staff sync/cancel actions because those already run as authenticated staff members with the correct permission.

**Migration**: `20261130000006_critical_payment_fixes.sql` — must be applied to the database.

### Fix 4: Webhook Authentication (All Routes)

| Route | Before | After |
|---|---|---|
| Platform webhook | Conditional auth (open if secret not set) | **Mandatory** — 503 if not configured |
| School webhook | No auth at all | **Bearer auth** — requires `SCHOOL_WEBHOOK_SECRET` |
| Platform checkout | No auth | **Session + permission check** |

### Fix 5: npm Vulnerabilities

Updated `next` to `^16.4.6` (7 cache-poisoning CVEs) and `sharp` to `^0.35.6` (4 libvips/libheif CVEs). Vulnerabilities reduced from 11 → 8 (remaining are dev-only).

---

## Environment Variables to Add

```env
# REQUIRED — platform webhook will refuse all requests without this:
PLATFORM_WEBHOOK_SECRET=<openssl rand -hex 32>

# RECOMMENDED — school webhook will refuse without this (falls back to CRON_SECRET):
SCHOOL_WEBHOOK_SECRET=<openssl rand -hex 32>

# Platform AzamPay (if not already set):
PLATFORM_AZAMPAY_APP_NAME=shule-desk-platform
PLATFORM_AZAMPAY_CLIENT_ID=<from AzamPay>
PLATFORM_AZAMPAY_CLIENT_SECRET=<from AzamPay>
PLATFORM_AZAMPAY_API_KEY=<from AzamPay>
PLATFORM_AZAMPAY_ENVIRONMENT=sandbox
```

---

## Migration Notes

### If you've already applied `20261130000002_restore_historical_selcom.sql`:

```sql
UPDATE public._local_migrations
SET name = '20261130000005_restore_historical_selcom.sql'
WHERE name = '20261130000002_restore_historical_selcom.sql';
```

### The critical payment migration (`20261130000006`):

This migration redefines `sync_gateway_order()` and `gateway_order_config()`. It is safe to apply on a live database — existing orders and payments are not affected. The only behavioral change is that direct calls to `sync_gateway_order()` from users without `finance.record_payment` will now be denied.
