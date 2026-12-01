# Definitive Production Readiness Fixes — Apply Guide

**11 files changed. Addresses ALL findings from the deep repository audit (1 December 2026).**

---

## Files Included

| # | File | Severity | What Changed |
|---|---|---|---|
| 1 | `supabase/migrations/20261130000010_production_readiness.sql` | **P0** | CI fix (student_id RLS), RETURNS TABLE, created_at→initiated_at, settlement_service role, mobile_money restriction, advisory lock, partial unique index |
| 2 | `supabase/migrations/20261130000005_restore_historical_selcom.sql` | **P1** | Removed _local_migrations dependency; supports custom tracker, Supabase tracker, or date-based fallback |
| 3 | `src/app/api/payments/platform/checkout/route.ts` | **P0** | Reused orders don't re-initiate MNO checkout (prevents duplicate payment prompts) |
| 4 | `src/app/api/payments/platform/webhook/route.ts` | **P0** | Role-separated settlement: settlement_service for token, authenticated for settlement |
| 5 | `src/app/api/cron/platform-sync/route.ts` | **P0** | Same role-separated settlement pattern |
| 6 | `src/lib/payments/webhook.ts` | **P0** | Same role-separated settlement pattern for school-fee payments |
| 7 | `src/app/(app)/subscription/page.tsx` | **P1** | Uses withUser() for RLS-aware invoice queries |
| 8 | `src/app/api/payments/platform/status/[token]/route.ts` | **P1** | Returns actual receipt_number from platform_receipts |
| 9 | `src/components/subscription/platform-payment-checkout.tsx` | **P1** | Displays receipt_number and invoice_number as separate fields |
| 10 | `vercel.json` | **P1** | Platform-sync cron: every 5 minutes instead of daily |
| 11 | `tests/db/platform-settlement.test.mjs` | **P1** | 11 database integration tests for settlement lifecycle |

**Deleted:** `supabase/migrations/20261130000002_restore_historical_selcom.sql` (duplicate timestamp with advanced_fee_engine)

---

## How to Apply

```bash
# 1. Copy files into your project root:
cp -r production-readiness-fixes/* /path/to/your/shule-desk/

# 2. Delete the duplicate migration:
rm -f supabase/migrations/20261130000002_restore_historical_selcom.sql

# 3. Apply the new migration:
supabase db push
# or manually:
psql $DATABASE_URL -f supabase/migrations/20261130000010_production_readiness.sql

# 4. Verify everything compiles and tests pass:
npx tsc --noEmit    # Expect: 0 errors
npm test            # Expect: 118/118 passing
npm run lint        # Expect: 0 errors

# 5. Run database integration tests (requires live PostgreSQL):
npm run test:db     # Tests settlement lifecycle, token security, concurrency

# 6. Generate required secrets:
PLATFORM_WEBHOOK_SECRET=$(openssl rand -hex 32)
SCHOOL_WEBHOOK_SECRET=$(openssl rand -hex 32)
```

---

## Verification Results (Pre-Package)

```
✓ npx tsc --noEmit    → 0 errors
✓ npm test             → 118 tests, 118 pass, 0 fail, 25 suites
✓ npm run lint         → 0 errors, 1 warning (pre-existing, unrelated)
```

---

## Every Finding Addressed

### P0-1: CI Failing — student_id RLS Policy References

**Problem:** `invoice_fee_snapshots` and `installment_schedules` don't have a `student_id` column, but their RLS read policies call `can_view_student_finance(school_id, student_id)`. This causes migration failure in CI.

**Fix:** Migration 000010 drops the broken policies and recreates them with a subquery that derives `student_id` through `invoice_id → invoices.student_id`:

```sql
create policy invoice_fee_snapshots_read ...
  using (
    public.has_permission(school_id, 'finance.view')
    or exists (
      select 1 from public.invoices inv
      where inv.id = invoice_fee_snapshots.invoice_id
        and inv.school_id = invoice_fee_snapshots.school_id
        and public.can_view_student_finance(inv.school_id, inv.student_id)
    )
  );
```

**Security impact:** Maintains the same access control — only users with `finance.view` permission or guardian-linked students can read financial snapshots. The join through `invoices` is the correct derivation path.

### P0-2: Checkout Route SQL Result Mismatch

**Problem:** Route executes `SELECT order_id, public_token, reused FROM create_platform_checkout(...)` but the function returns `jsonb` (a single value, not columns).

**Fix:** Migration 000010 changes the function signature from `returns jsonb` to `returns table (order_id text, public_token text, reused boolean)`. The function body uses `RETURN NEXT` for output.

### P0-3: Nonexistent Column `created_at`

**Problem:** Idempotency lookup uses `ORDER BY created_at DESC` but the table column is `initiated_at`.

**Fix:** Changed to `ORDER BY pco.initiated_at DESC` in migration 000010.

### P0-4: Settlement Token Execution Path Broken

**Problem:** Migration 000009 revoked `issue_settlement_token` from `authenticated`, but the application sets `DB_APP_ROLE=authenticated` before calling it. This causes a runtime permission error.

**Fix — Role-Separated Settlement Architecture:**

```
Application server (pool connection as supabase_admin/service_role)
  │
  ├─ Regular queries: SET LOCAL ROLE authenticated + JWT sub
  │   → RLS enforced, tenant isolation active
  │
  ├─ Token issuance: SET LOCAL ROLE settlement_service
  │   → Dedicated nologin role, ONLY role with issue_settlement_token
  │
  └─ Settlement: SET LOCAL ROLE authenticated + JWT sub
      → settle_verified_* wrappers execute (SECURITY DEFINER)
```

Migration 000010 creates the `settlement_service` role:
```sql
CREATE ROLE settlement_service NOLOGIN NOINHERIT;
GRANT EXECUTE ON FUNCTION issue_settlement_token(...) TO settlement_service;
REVOKE ALL ON FUNCTION issue_settlement_token(...) FROM public, anon, authenticated;
```

All three settlement call sites (platform webhook, cron, school-fee webhook) are updated to:
1. `SET LOCAL ROLE settlement_service` → issue token
2. `SET LOCAL ROLE authenticated` → settle with token

### P0-5: Mobile Money Payment Forgery

**Problem:** `record_platform_payment()` accepts `mobile_money` as a method, allowing any authorized user to create a mobile_money payment record without AzamPay verification.

**Fix:** The function now rejects `mobile_money` with an explicit error message:
```sql
IF p_method NOT IN ('bank_transfer', 'manual') THEN
  RAISE EXCEPTION 'Method % is not allowed for direct recording.
    Gateway payments must use the verified settlement path.', p_method;
END IF;
```

Mobile money payments can ONLY be recorded through the verified token path: `issue_settlement_token → settle_verified_platform_order → sync_platform_checkout`.

### P1-1: Concurrency-Unsafe Idempotency

**Problem:** Two simultaneous checkout requests could both pass the "find existing pending order" check and create duplicate orders.

**Fix — Dual protection:**
1. **Advisory lock per invoice:** `pg_advisory_xact_lock(invoice_uuid_hash)` — serializes checkout creation within a transaction
2. **Partial unique index:** `CREATE UNIQUE INDEX ... WHERE status IN ('pending', 'processing')` — database-level enforcement that at most one active order exists per invoice

### P1-2: Migration History — Duplicate Timestamps + _local_migrations

**Problem:** Two migrations share timestamp `20261130000002`, and the restore migration depends on `public._local_migrations` which only exists with the custom runner.

**Fix:**
- Deleted `20261130000002_restore_historical_selcom.sql` (identical copy of 000005)
- Updated `20261130000005_restore_historical_selcom.sql` with a 3-strategy fallback:
  1. Check `public._local_migrations` (custom runner)
  2. Check `supabase_migrations.schema_migrations` (Supabase)
  3. Fall back to the migration file's creation date as cutoff

### P1-3: Subscription Page Bypasses RLS

**Problem:** `pool.query()` doesn't set the authenticated role, so RLS is not enforced.

**Fix:** Replaced with `withUser(ctx.userId, async (db) => { ... })` which sets the authenticated role and JWT subject, ensuring RLS policies apply.

### P1-4: Receipt Number Not Returned/Displayed

**Problem:** Status endpoint returned `invoice_number` labeled as receipt. No actual receipt number was available.

**Fix:**
- Status endpoint now joins through `platform_subscription_payments → platform_receipts` to return the actual `receipt_number`
- Checkout component displays `Receipt: PRCT-000001` and `Invoice: INV-...` as separate fields

### P1-5: Cron Schedule Too Infrequent

**Problem:** Platform-sync runs once daily. Pending orders could wait 24 hours.

**Fix:** Changed to `*/5 * * * *` (every 5 minutes). Note: requires Vercel Pro plan (Hobby only supports daily crons).

### P1-6: Missing Database Integration Tests

**Problem:** No tests for the new settlement path, token lifecycle, or concurrency behavior.

**Fix:** Created `tests/db/platform-settlement.test.mjs` with 11 test cases covering:
- Token issuance and consumption
- Unauthorized token issuance rejection
- Expired token rejection
- Token reuse (atomic consumption) prevention
- Mobile money direct recording rejection
- Manual payment recording (allowed for admins)
- Checkout idempotency (concurrent requests)
- Wrong school rejection
- Full settlement flow (payment + receipt + subscription renewal)
- Duplicate webhook safety
- Permission enforcement

---

## Role Architecture

```
┌─────────────────────────────────────────────────────┐
│                  PostgreSQL Server                   │
│                                                      │
│  ┌──────────────┐  ┌───────────────────┐            │
│  │ authenticated│  │ settlement_service │            │
│  │ (RLS-active) │  │ (nologin, tokens)  │            │
│  │              │  │                    │            │
│  │ GRANT:       │  │ GRANT:             │            │
│  │ • create_    │  │ • issue_           │            │
│  │   platform_  │  │   settlement_     │            │
│  │   checkout   │  │   token           │            │
│  │ • settle_    │  │                    │            │
│  │   verified_* │  │ NO GRANT:          │            │
│  │ • record_    │  │ • settle_verified │            │
│  │   platform_  │  │ • create_         │            │
│  │   payment    │  │   platform_       │            │
│  │   (manual/   │  │   checkout        │            │
│  │    bank only)│  │ • record_         │            │
│  │              │  │   platform_       │            │
│  └──────────────┘  │   payment         │            │
│                     └───────────────────┘            │
└─────────────────────────────────────────────────────┘
```

The `settlement_service` role:
- Cannot be used for login (`NOLOGIN`)
- Does not inherit privileges (`NOINHERIT`)
- Can ONLY call `issue_settlement_token()`
- Has INSERT/SELECT/UPDATE on `settlement_verifications` (needed by the token functions)
- Cannot access any other tables or functions

---

## Settlement Flow (After Fix)

```
Payment arrives at AzamPay
  ↓
AzamPay webhook → /api/payments/platform/webhook
  ↓
Bearer auth (PLATFORM_WEBHOOK_SECRET)
  ↓
Query order from DB (pool — no role needed)
  ↓
Verify with AzamPay status API (external)
  ↓
┌─ TRANSACTION BEGIN ─────────────────────────────────┐
│                                                      │
│  SET LOCAL ROLE settlement_service                   │
│  → issue_settlement_token(school, order, amount...)  │
│  → Returns one-time token                           │
│                                                      │
│  SET LOCAL ROLE authenticated                        │
│  SET request.jwt.claim.sub = admin_user_id            │
│  → settle_verified_platform_order(token)             │
│    → Atomic UPDATE...WHERE consumed=false            │
│    → sync_platform_checkout(order, 'paid', ...)      │
│      → INSERT payment + receipt                      │
│      → UPDATE invoice → 'paid'                       │
│      → UPDATE subscription → renewed                 │
│                                                      │
└─ COMMIT ─────────────────────────────────────────────┘
```

---

## What Was NOT Changed

Per the audit's instruction: "Do not rewrite the working academic, attendance, school finance, or other existing modules."

Untouched modules:
- Academic (classes, subjects, enrollments, grades)
- Attendance tracking
- School finance (fee definitions, invoices, manual payments)
- Communication (announcements, SMS)
- Storage (document uploads/downloads)
- All school-level functionality

Only platform-level payment processing, the subscription page, the database trust boundary, and settlement execution paths were modified.
