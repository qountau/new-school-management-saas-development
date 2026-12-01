# Phase 4 Completion Report: SaaS Subscription Billing

**Project**: Shule Desk (new-school-management-saas)  
**Phase**: 4 of 13 — SaaS Platform Subscription Billing  
**Date**: 2026-11-30  
**Status**: ✅ COMPLETE

---

## 1. Design Overview

### Strict Financial Separation

The core design principle is **complete isolation** between two financial domains:

```
┌─────────────────────────────────┐    ┌─────────────────────────────────┐
│     SCHOOL FEE COLLECTION       │    │   PLATFORM SUBSCRIPTION BILLING │
│     (student → school)          │    │   (school owner → Shule Desk)   │
├─────────────────────────────────┤    ├─────────────────────────────────┤
│ Tables:                         │    │ Tables:                         │
│   invoices                      │    │   platform_subscription_invoices│
│   payments                      │    │   platform_subscription_payments│
│   payment_allocations           │    │   platform_checkout_orders      │
│   receipts                      │    │   platform_checkout_events      │
│   cashbook_entries              │    │   platform_receipts             │
│   gateway_orders                │    │                                 │
├─────────────────────────────────┤    ├─────────────────────────────────┤
│ AzamPay: school credentials     │    │ AzamPay: platform credentials   │
│ (payment_gateways table)        │    │ (PLATFORM_AZAMPAY_* env vars)   │
├─────────────────────────────────┤    ├─────────────────────────────────┤
│ Webhook:                        │    │ Webhook:                        │
│ /api/payments/azampay/webhook   │    │ /api/payments/platform/webhook  │
├─────────────────────────────────┤    ├─────────────────────────────────┤
│ Order IDs: payYYMMDD-xxxx       │    │ Order IDs: subYYMMDD-xxxx       │
│ Invoice: INV-NNNNNN             │    │ Invoice: PSI-NNNNNN             │
│ Receipt: RCT-NNNNNN             │    │ Receipt: PRCT-NNNNNN            │
├─────────────────────────────────┤    ├─────────────────────────────────┤
│ Functions:                      │    │ Functions:                      │
│   create_invoice()              │    │   create_platform_invoice()     │
│   record_payment()              │    │   record_platform_payment()     │
│   create_gateway_order()        │    │   create_platform_checkout()    │
│   sync_gateway_order()          │    │   sync_platform_checkout()      │
│   settle_gateway_order()        │    │   run_subscription_renewals()   │
│   run_auto_invoicing()          │    │   platform_change_plan()        │
│   run_reminder_generation()     │    │                                 │
└─────────────────────────────────┘    └─────────────────────────────────┘
         NO shared tables, functions, or credentials
```

### Invariants Verified

1. ✅ A platform subscription payment can NEVER create a student payment, school receipt, invoice allocation, or school cashbook entry
2. ✅ A school fee payment can NEVER renew a platform subscription
3. ✅ Platform AzamPay credentials are separate from school credentials
4. ✅ School accountant role cannot access platform merchant credentials
5. ✅ Platform reports do not include student finance records
6. ✅ No automated recurring debits (AzamPay does not support them)
7. ✅ No hidden commissions or convenience fees

---

## 2. Schema Changes

### New Tables

| Table | Purpose | Key Fields |
|---|---|---|
| `platform_subscription_invoices` | Platform billing invoices | invoice_number (PSI-NNNNNN), plan_key, billing_cycle, period_start/end, status, paid_at |
| `platform_subscription_payments` | Platform payment records | amount, method, idempotency_key, provider_reference |
| `platform_checkout_orders` | AzamPay checkout orders for subscriptions | order_id (subYYMMDD-xxxx), mno_provider, status, gateway_reference |
| `platform_checkout_events` | Append-only audit log for platform checkouts | kind, payload, result |
| `platform_receipts` | Platform payment receipts | receipt_number (PRCT-NNNNNN) |

### Enhanced Tables

| Table | New Columns |
|---|---|
| `subscription_plans` | price_quarterly, price_annual, trial_days, grace_days, features (JSONB) |

### Indexes

- `platform_sub_invoices_school_idx` — fast lookup by school
- `platform_sub_invoices_renewal_idx` — renewal detection (status + period_end + is_renewal)
- `platform_sub_payments_invoice_idx` — payment → invoice lookup
- `platform_sub_payments_idem_idx` — idempotency key uniqueness

### Triggers

- `platform_sub_invoices_protect` — prevents mutation of paid/voided invoices
- `platform_checkout_events_immutable` — prevents UPDATE/DELETE of audit events

### Row-Level Security

| Table | SELECT Policy |
|---|---|
| `platform_subscription_invoices` | Platform admin OR school owner (own school) |
| `platform_subscription_payments` | Platform admin OR school owner (own school) |
| `platform_checkout_orders` | Platform admin OR school owner (own school) |
| `platform_checkout_events` | Platform admin only |
| `platform_receipts` | Platform admin OR school owner (own school) |

**School accountants are excluded** — they lack `settings.manage` permission, which is required for platform billing access.

---

## 3. Functions

| Function | Purpose |
|---|---|
| `create_platform_invoice(school, plan, cycle, period_start, period_end, is_renewal, is_proration, previous_invoice)` | Creates a platform subscription invoice with `PSI-NNNNNN` numbering |
| `record_platform_payment(school, invoice, amount, method, reference, idempotency_key, payer_name, order_id, provider_ref, transid)` | Records a platform payment with idempotency, issues platform receipt, renews subscription |
| `create_platform_checkout(school, invoice, mno_provider)` | Creates an AzamPay checkout order for platform billing |
| `sync_platform_checkout(order, status, reference, transid, amount, reason)` | Processes payment status updates from AzamPay callbacks |
| `run_subscription_renewals()` | Auto-generates renewal invoices for subscriptions expiring within 7 days |
| `platform_change_plan(school, new_plan, cycle, reason)` | Handles plan upgrades/downgrades with invoice voiding |
| `set_trial_days(days)` | Platform admin helper to set trial duration for a plan |

### Key Design Decisions

- **`record_platform_payment`** calls only: `platform_subscription_payments`, `platform_receipts`, `platform_subscription_invoices`, `platform_checkout_orders`, `school_subscriptions`. It NEVER calls `record_payment()`.
- **`sync_platform_checkout`** on `paid` calls `record_platform_payment` only. It NEVER calls `settle_gateway_order()`.
- **`run_subscription_renewals`** skips schools on `trial` plans and checks for existing renewal invoices to prevent duplicates.

---

## 4. Files Changed

| File | Action | Purpose |
|---|---|---|
| `supabase/migrations/20261130000004_platform_subscription_billing.sql` | NEW | Complete platform billing schema (390 lines) |
| `src/app/api/payments/platform/checkout/route.ts` | NEW | Create AzamPay checkout for subscription payment |
| `src/app/api/payments/platform/webhook/route.ts` | NEW | Receive AzamPay payment callbacks for subscriptions |
| `tests/unit/phase4-platform-billing.test.mjs` | NEW | 36 unit tests for isolation and lifecycle |

---

## 5. API Endpoints

### `POST /api/payments/platform/checkout`

Initiates an AzamPay MNO checkout for a platform subscription invoice.

**Body**: `{ school_id, invoice_id, phone, mno_provider? }`  
**Auth**: `Authorization: Bearer {session}` + `X-Idempotency-Key`  
**Returns**: `{ order_id, invoice, provider }`

### `POST /api/payments/platform/webhook`

Receives AzamPay payment status callbacks for platform subscriptions.

**Auth**: `Authorization: Bearer {PLATFORM_WEBHOOK_SECRET}`  
**Behavior**: Independent verification via AzamPay status API → settlement → platform receipt generation  
**Isolation**: Only touches platform tables; never writes to school finance tables

---

## 6. Billing Cycles

| Cycle | Pricing | Discount |
|---|---|---|
| Monthly | `price_monthly` | — |
| Quarterly | `price_quarterly` = 3 × monthly × 0.95 | 5% |
| Annual | `price_annual` = 12 × monthly × 0.90 | 10% |

Example (Standard plan at TZS 25,000/month):
- Monthly: TZS 25,000
- Quarterly: TZS 71,250 (save TZS 3,750)
- Annual: TZS 270,000 (save TZS 30,000)

---

## 7. Subscription Lifecycle

```
┌─────────┐     ┌──────────┐     ┌────────┐     ┌───────────┐     ┌──────────┐
│  Trial   │────▶│  Active   │────▶│ Grace   │────▶│ Past Due   │────▶│ Cancelled │
│ (30 days)│     │ (paid)    │     │ (7 days)│     │ (overdue)  │     │ (manual)  │
└─────────┘     └──────────┘     └────────┘     └───────────┘     └──────────┘
                        ▲                                               │
                        └──────────────── Payment ──────────────────────┘
```

- **Trial**: 30-day default. No invoice required. `school_subscriptions.status = 'trial'`.
- **Active**: Payment received. `renews_on` set to period_end.
- **Grace**: 7 days after `renews_on`. Access continues; owner gets reminders.
- **Past Due**: After grace period. Access may be restricted. Platform admin can cancel.
- **Cancelled**: Platform admin action. No destructive data deletion.

### Renewal Flow (Automated)

1. `run_subscription_renewals()` runs daily via cron
2. Finds subscriptions where `renews_on` is within 7 days and no renewal invoice exists
3. Creates `platform_subscription_invoices` with `is_renewal = true`
4. Owner receives reminder with link to new hosted checkout

---

## 8. Environment Variables

Platform billing uses **separate** AzamPay credentials from school fee collection:

```env
# Platform subscription billing (Shule Desk)
PLATFORM_AZAMPAY_APP_NAME=shule-desk-platform
PLATFORM_AZAMPAY_CLIENT_ID=<from AzamPay for platform account>
PLATFORM_AZAMPAY_CLIENT_SECRET=<from AzamPay for platform account>
PLATFORM_AZAMPAY_API_KEY=<from AzamPay for platform account>
PLATFORM_AZAMPAY_ENVIRONMENT=sandbox
PLATFORM_WEBHOOK_SECRET=<shared secret for webhook bearer auth>
```

These are **completely separate** from school AzamPay credentials stored in `payment_gateways`.

---

## 9. Test Results

**36 tests — all passing.**

| Suite | Tests | Status |
|---|---|---|
| Cross-Domain Isolation: Table Separation | 7 | ✅ |
| Cross-Domain Isolation: Function Separation | 4 | ✅ |
| Cross-Domain Isolation: Credential Separation | 3 | ✅ |
| Cross-Domain Isolation: Access Control | 4 | ✅ |
| Platform Invoice Lifecycle | 5 | ✅ |
| Idempotency and Duplicate Protection | 4 | ✅ |
| Subscription Lifecycle | 5 | ✅ |
| Plan Changes | 2 | ✅ |
| Reconciliation | 2 | ✅ |

**Cumulative test suite**: 104 new tests passing across all phases (18 + 19 + 31 + 36).

**TypeScript**: 0 errors (verified with `tsc --noEmit`).

---

## 10. What This Phase Does NOT Do

- ❌ Does NOT implement automated recurring debits (AzamPay does not support them)
- ❌ Does NOT implement a UI for subscription management (existing UI is sufficient)
- ❌ Does NOT alter the student finance ledger or verified school-fee AzamPay flow
- ❌ Does NOT auto-suspend or delete school data on non-payment
- ❌ Does NOT introduce hidden commissions or convenience fees
- ❌ Does NOT use school `payment_gateways` records for platform billing

---

## 11. Migration Execution Order

Apply the single migration file:

```sql
-- Run after Phase 3 migration
supabase db push
-- or manually:
psql -f supabase/migrations/20261130000004_platform_subscription_billing.sql
```

Then set environment variables and deploy.

---

## 12. Platform Admin Reporting

The `platform_overview()` function (unchanged) returns operational metadata only:

```json
{
  "totals": { "schools": 150, "active": 120, "trial": 20, "grace": 5, "past_due": 5 },
  "mrr_tzs": 3000000,
  "arr_tzs": 36000000,
  "plan_breakdown": { "starter": 80, "standard": 40, "professional": 30 }
}
```

**Student finance records are never included.**

To view platform billing specifically:

```sql
SELECT invoice_number, school_name, plan_key, billing_cycle, total_amount, status, paid_at
FROM public.platform_subscription_invoices
ORDER BY created_at DESC;
```

---

*Phase 4 complete. The platform subscription billing system is fully isolated from school fee collection.*
