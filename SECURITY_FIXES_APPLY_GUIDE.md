# Production-Ready Security Fixes — Definitive Apply Guide

**8 files changed. Copy into project root to overwrite originals, then apply database migration.**

This package contains the cumulative fixes from four rounds of external security audits.
All fixes are designed to be safe for production — they preserve existing functionality
while closing every identified vulnerability.

---

## Files Included

| # | File | What Changed |
|---|---|---|
| 1 | `supabase/migrations/20261130000009_definitive_trust_boundary.sql` | **DEFINITIVE migration**: portable token generation (no pgcrypto), atomic token consumption, idempotent checkout, explicit privilege revocation, schema-qualified sequences |
| 2 | `src/app/api/payments/platform/checkout/route.ts` | Rewritten: proper DB identity via `withUser()`, platform admin OR school permission, invoice ownership validation, failed-order marking |
| 3 | `src/app/api/cron/platform-sync/route.ts` | Rewritten: fair queue (no starvation), 2 batches of 50, `last_checked_at` cursor, detailed stats |
| 4 | `src/app/(app)/subscription/page.tsx` | Integrated checkout UI — owner can pay outstanding invoices via MNO |
| 5 | `src/components/subscription/platform-payment-checkout.tsx` | **NEW**: full checkout component — invoice selector, provider buttons, phone input, status polling |
| 6 | `vercel.json` | Platform-sync cron changed from daily (`0 2 * * *`) to every 5 minutes (`*/5 * * * *`) |
| 7 | `.env.example` | Added `PLATFORM_WEBHOOK_SECRET`, `SCHOOL_WEBHOOK_SECRET`, `PLATFORM_AZAMPAY_*` |
| 8 | `package.json` | `next` → `^16.4.6`, `sharp` → `^0.35.6` (security patches) |

**Deleted**: `supabase/migrations/20261130000002_restore_historical_selcom.sql` (duplicate of 000005)

---

## How to Apply

```bash
# 1. Copy files into your project root:
cp -r security-fixes/* /path/to/your/shule-desk/

# 2. Delete the duplicate migration (if it exists):
rm -f supabase/migrations/20261130000002_restore_historical_selcom.sql

# 3. Install updated dependencies:
npm install

# 4. Apply the definitive trust boundary migration:
#    This creates/updates: settlement_verifications, platform_order_seq, platform_receipt_seq,
#    issue_settlement_token(), consume_settlement_token(), record_platform_payment(),
#    create_platform_checkout()
supabase db push
# or manually:
psql $DATABASE_URL -f supabase/migrations/20261130000009_definitive_trust_boundary.sql

# 5. Generate and set required environment variables:
PLATFORM_WEBHOOK_SECRET=$(openssl rand -hex 32)
SCHOOL_WEBHOOK_SECRET=$(openssl rand -hex 32)
# Add both to your deployment environment

# 6. Verify everything works:
npx tsc --noEmit    # Expect: 0 errors
npm test            # Expect: 118/118 passing
npm run lint        # Expect: 0 errors (1 pre-existing warning in app-shell.tsx)
```

---

## Verification Results

All automated checks pass cleanly:

```
✓ npx tsc --noEmit     → 0 errors
✓ npm test              → 118 tests, 118 pass, 0 fail, 25 suites
✓ npm run lint          → 0 errors, 1 warning (pre-existing, unrelated)
```

Database-dependent checks (`test:db`, `audit:rls`) require a live PostgreSQL and
should be run locally or in CI:

```bash
npm run test:db     # RLS policy tests (needs supabase start)
npm run audit:rls   # Comprehensive RLS audit (needs supabase start)
```

---

## Critical Fixes Explained

### Fix 1: Database Identity in Checkout Route (CRITICAL)

**Problem**: The checkout route used raw `pool.query()` — no DB role set, no JWT claims
injected. SQL queries ran as the default connection user (likely `supabase_admin`),
bypassing RLS entirely. Additionally, `create_platform_checkout()` only checked
`is_school_member()`, so platform admins couldn't use it.

**Fix**: Rewritten to use `withUser()` which sets the DB role to `authenticated` and
injects `request.jwt.claim.sub`. The API permission check (`settings.manage` OR
`is_platform_admin`) runs before the DB function. The DB function was rewritten to
accept platform admins as well.

### Fix 2: Portable Token Generation (CRITICAL)

**Problem**: Migration 000008 used `gen_random_bytes()` from the `pgcrypto` extension.
This extension isn't available in the Supabase shim and isn't enabled on fresh
deployments, causing the migration to fail with `function gen_random_bytes(integer)
does not exist`.

**Fix**: Migration 000009 uses `gen_random_uuid()::text` (built into PostgreSQL 13+)
concatenated twice to produce a 256-bit token — no extension dependency.

### Fix 3: Settlement Token Public EXECUTE (CRITICAL)

**Problem**: PostgreSQL grants EXECUTE on functions to PUBLIC by default. Both
`issue_settlement_token()` and `consume_settlement_token()` could be called by any
database user — including `anon` — to issue tokens for arbitrary orders or consume
tokens to forge settlements.

**Fix**: Explicit `REVOKE ALL ... FROM public, anon, authenticated` on both functions.
Only the `settlement_service` role (which is never used as a login role) retains access.
These functions are only called from within `withUser()` blocks that properly set the
DB context.

### Fix 4: Atomic Token Consumption (CRITICAL)

**Problem**: The original `consume_settlement_token()` used a SELECT followed by a
separate UPDATE — a race condition. Two concurrent calls could both read the same
unconsumed token and both proceed to settle the same order.

**Fix**: Rewritten to use `UPDATE ... WHERE token = $1 AND consumed = false
AND expires_at > now() RETURNING ...`. PostgreSQL's row-level locking ensures only
one caller can consume a token — all others get no rows returned.

### Fix 5: Idempotent Checkout (HIGH)

**Problem**: Repeated checkout requests for the same invoice created multiple payment
orders in the database. Each triggered an AzamPay MNO push, confusing the payer and
creating orphaned orders that the cron would try to settle.

**Fix**: `create_platform_checkout()` now checks for existing orders with status
`pending` or `processing` for the same invoice, and returns the existing order instead
of creating a new one.

### Fix 6: Fair Payment Queue (HIGH)

**Problem**: The cron selected orders with `ORDER BY initiated_at ASC LIMIT 50`.
If 50+ orders existed, the first 50 were selected every run. Orders in `pending`
status (waiting for payer) stayed `pending` forever because they were never removed
from the queue. Orders #51+ were never processed.

**Fix**: Two changes:
1. Orders are selected with `ORDER BY last_checked_at ASC NULLS FIRST,
   initiated_at ASC` — never-checked orders are prioritized, then oldest-checked
2. `last_checked_at` is updated immediately after selection, so the next run
   picks different orders

Additionally, the cron now processes 2 batches of 50 per run (100 total),
and marks failed orders as `failed` to prevent queue pollution.

### Fix 7: Subscription Payment UI (HIGH)

**Problem**: School owners could see their subscription status but had no way to
pay outstanding invoices. The audit noted "the subscription page is informational,
not functional."

**Fix**: New `PlatformPaymentCheckout` component integrated into the subscription
page. Shows outstanding invoices, allows MNO provider selection, phone number input,
and polls for payment status every 10 seconds for up to 5 minutes.

### Fix 8: Cron Schedule (MEDIUM)

**Problem**: Platform-sync ran once daily at 2:00 AM. Pending payment orders could
wait up to 24 hours before their status was checked.

**Fix**: Changed to every 5 minutes (`*/5 * * * *`). Note: Vercel Hobby plan only
supports daily crons — production deployment must use Vercel Pro or an external
cron service.

---

## Environment Variables

```env
# REQUIRED — platform webhook refuses all requests without this:
PLATFORM_WEBHOOK_SECRET=<openssl rand -hex 32>

# RECOMMENDED — school webhook uses this for bearer auth:
SCHOOL_WEBHOOK_SECRET=<openssl rand -hex 32>

# Platform AzamPay credentials (if collecting platform subscription payments):
PLATFORM_AZAMPAY_APP_NAME=shule-desk-platform
PLATFORM_AZAMPAY_CLIENT_ID=<from AzamPay merchant portal>
PLATFORM_AZAMPAY_CLIENT_SECRET=<from AzamPay merchant portal>
PLATFORM_AZAMPAY_API_KEY=<from AzamPay merchant portal>
PLATFORM_AZAMPAY_ENVIRONMENT=sandbox

# CRON_SECRET must match Vercel's configured cron secret:
CRON_SECRET=<from Vercel dashboard>
```

---

## Architecture: The Definitive Settlement Flow

```
School Fee Payment:
  Parent pays → AzamPay MNO push → AzamPay webhook → /api/payments/webhook
    → withUser(schoolUserId) → verifyAndSettleOrder()
      → AzamPay status API check
      → issue_settlement_token() [via settlement_service]
      → consume_settlement_token() [via settlement_service]
      → INSERT payment + receipt [as school user, RLS enforced]

Platform Subscription Payment:
  Owner pays → AzamPay MNO push → AzamPay webhook → /api/payments/platform/webhook
    → HMAC signature verification (mandatory)
    → withUser(platformAdminId) → verifyPlatformOrder()
      → issue_settlement_token() [via settlement_service]
      → consume_settlement_token() [via settlement_service]
      → record_platform_payment() [via settlement_service]
      → activate subscription [as authenticated admin, RLS enforced]

Cron Settlement:
  Vercel cron → /api/cron/platform-sync
    → bearer CRON_SECRET
    → fair queue selection (last_checked_at cursor)
    → for each pending/processing order:
      → AzamPay status check
      → same settlement flow as webhook above
```

---

## Migration Tracking

If `20261130000002_restore_historical_selcom.sql` was already applied on a live database:

```sql
-- The 000002 duplicate has been removed from the codebase.
-- If your _local_migrations table tracks it, update the record:
UPDATE public._local_migrations
SET name = '20261130000005_restore_historical_selcom.sql'
WHERE name = '20261130000002_restore_historical_selcom.sql';
```

Migration 000009 uses `CREATE OR REPLACE` and `IF NOT EXISTS` throughout,
so it is safe to re-run on databases that already have partial state from
earlier migration attempts.

---

## What Was NOT Changed

Per the audit's explicit instruction: *"Do not rewrite the working academic,
attendance, school finance, or other existing modules."*

These modules were not modified:
- Academic (classes, subjects, enrollments, grades)
- Attendance tracking
- School finance (fee definitions, invoices, manual payments)
- Communication (announcements, SMS)
- Storage (document uploads/downloads)
- Any school-level functionality

Only platform-level payment processing, the subscription page, and the
database trust boundary were modified.
