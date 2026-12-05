# Stage 1 — Selcom Removal Inventory & AzamPay Migration Plan

**Date:** 2026-11-30  
**Repository:** `qountau/new-school-management-saas-development`  
**Branch:** `master` (commit `64d2d14`)  
**Working tree:** Clean — no uncommitted changes

---

## 1. Repository Audit Summary

### Current Architecture
- **Stack:** Next.js 16 App Router, TypeScript, PostgreSQL (Neon), Drizzle (minimal), RLS
- **Payment module:** `src/lib/payments/` — Selcom-only gateway client + generic infrastructure
- **Database:** Provider-neutral `gateway_orders`, `gateway_events`, `payment_gateways` tables with Selcom-specific check constraints and default values
- **Feature flags:** `ONLINE_PAYMENTS_ENABLED` + `ONLINE_PAYMENTS_PILOT_SCHOOL`
- **Secrets:** AES-256-GCM encrypted at rest via `secret-box.ts` (provider-neutral)
- **Settlement:** Idempotent via `record_payment()` + `sync_gateway_order()` (provider-neutral logic)
- **AzamPay references:** **Zero** — clean slate

### Key Database Functions (Provider-Neutral — PRESERVE)
| Function | Purpose | Selcom-Coupled? |
|---|---|---|
| `create_gateway_order()` | Creates order row, checks balance/permissions | YES — hardcodes `'selcom'` in INSERT |
| `gateway_order_attach_checkout()` | Stores checkout URL/reference | NO — generic |
| `sync_gateway_order()` | State machine + settlement via `record_payment()` | NO — generic |
| `gateway_order_config()` | Service-role credential lookup for webhook | NO — generic (reads `payment_gateways`) |
| `public_gateway_order()` | Public payment page data | NO — generic |
| `log_gateway_event()` | Append-only event log | NO — generic |
| `record_payment()` | Core finance settlement | NO — completely generic |

---

## 2. Complete Removal Inventory

### A. Files to REMOVE (Selcom-specific, no reusable logic)

| # | File | Description |
|---|---|---|
| 1 | `src/lib/payments/selcom.ts` | Selcom API client: signing, create-order, status, wallet-push, cancel, types |
| 2 | `src/app/api/payments/selcom/webhook/route.ts` | Selcom webhook endpoint |

### B. Files to REPLACE (rewrite with AzamPay logic)

| # | File | Current Selcom Usage | AzamPay Replacement |
|---|---|---|---|
| 3 | `src/lib/payments/gateway.ts` | `toSelcomConfig()`, imports `SELCOM_PROD_URL`, `SelcomConfig` type | `toAzamPayConfig()`, AzamPay host constants, `AzamPayConfig` type |
| 4 | `src/lib/payments/webhook.ts` | Imports `SelcomEnvelope`, `selcomOrderStatus`, `mapOrderOutcome`, `envelopeAmount`, `toSelcomConfig` | AzamPay webhook verification, status mapping |
| 5 | `src/app/(app)/finance/payments/online/actions.ts` | Imports `selcomCreateOrder`, `selcomWalletPush`, `selcomOrderStatus`, `selcomCancelOrder`, `SelcomError`, `toSelcomConfig` | AzamPay MNO checkout, status check, cancel |
| 6 | `src/app/(app)/settings/payments/page.tsx` | Imports `SELCOM_PROD_URL`, `SELCOM_TEST_URL`, displays Selcom-specific labels | AzamPay sandbox/production URLs, AzamPay credential fields |
| 7 | `src/app/(app)/settings/payments/actions.ts` | Imports `selcomOrderStatus`, `toSelcomConfig`, writes `'selcom'` as provider | AzamPay connectivity test, `'azampay'` provider |
| 8 | `src/lib/i18n/payments.ts` | ~15 strings reference "Selcom" by name in EN and SW | AzamPay-specific strings |
| 9 | `tests/db/online-payments.test.mjs` | Comments reference Selcom; tests DB contract (provider-neutral) | Update comments, keep DB-contract tests, add AzamPay-specific tests |

### C. Files to UPDATE (minor changes — comments, env hints, docs)

| # | File | Change |
|---|---|---|
| 10 | `src/lib/flags.ts` | Update comment from "Selcom" to "AzamPay" |
| 11 | `.env.example` | Update comment; add AzamPay env var names |
| 12 | `docs/STATUS.md` | Update "Online payments (Selcom)" to AzamPay |
| 13 | `docs/IMPROVEMENTS-2026-11-29.md` | Update Selcom references |
| 14 | `package.json` | Remove `selcom-apigw-client` dependency |
| 15 | `package-lock.json` | Regenerated after `npm uninstall selcom-apigw-client` |

### D. Files to PRESERVE (provider-neutral, no changes needed)

| # | File | Why |
|---|---|---|
| 16 | `src/lib/payments/bearer.ts` | Generic bearer token matching (constant-time) |
| 17 | `src/lib/payments/secret-box.ts` | Generic AES-256-GCM encryption for any provider's secrets |
| 18 | `src/dal/payments.ts` | Generic DAL: `gatewayConfig()`, `gatewaySettings()`, `onlineFormData()`, `listOnlineOrders()`, `onlineOrderDetail()`, `publicOrder()`, `publicOrderStatus()` |
| 19 | `src/lib/nav.ts` | Nav entries for online payments (no Selcom reference) |
| 20 | `src/app/api/payments/status/[token]/route.ts` | Generic public status polling |
| 21 | `src/app/(app)/finance/payments/online/page.tsx` | Generic order list UI |
| 22 | `src/app/(app)/finance/payments/online/new/page.tsx` | Generic new order form |
| 23 | `src/app/(app)/finance/payments/online/[orderId]/page.tsx` | Generic order detail UI |
| 24 | `src/components/payments/OrderStatus.tsx` | Generic status badge |
| 25 | `src/components/payments/StatusPoller.tsx` | Generic status polling |
| 26 | `src/components/payments/CopyField.tsx` | Generic copy-to-clipboard |
| 27 | `src/app/pay/[token]/page.tsx` | Generic public payment page |

### E. Migrations to PRESERVE (immutable history)

| # | File | Why |
|---|---|---|
| 28 | `supabase/migrations/20260101000015_online_payments.sql` | Immutable migration history — creates tables with `'selcom'` constraint |
| 29 | `supabase/migrations/20261129000006_online_payments_gate.sql` | Immutable migration history — updates `create_gateway_order()` with `'selcom'` |

### F. New Migration to ADD

| # | File | Purpose |
|---|---|---|
| 30 | `supabase/migrations/20261130000001_azampay_provider_switch.sql` | Forward migration: change provider constraints to `'azampay'`, update `create_gateway_order()`, update any existing Selcom rows to inert historical records |

---

## 3. Proposed Folder Structure

```
src/lib/payments/
├── azampay/
│   ├── client.ts          # Typed AzamPay API client (token, MNO, bank, status)
│   ├── config.ts          # Sandbox/production hosts, credential types, allowlists
│   └── types.ts           # Request/response types, status mapping
├── gateway.ts             # Generic: appOrigin(), getGatewaySecrets(), toAzamPayConfig()
├── webhook.ts             # AzamPay webhook processing (replaces Selcom version)
├── bearer.ts              # PRESERVE — generic bearer matching
└── secret-box.ts          # PRESERVE — generic AES-256-GCM

src/app/api/payments/
├── azampay/
│   └── webhook/
│       └── route.ts       # AzamPay webhook endpoint
├── status/
│   └── [token]/
│       └── route.ts       # PRESERVE — generic public status poll
└── selcom/                # REMOVE entirely
    └── webhook/
        └── route.ts
```

---

## 4. Database Migration Plan

### New Forward Migration: `20261130000001_azampay_provider_switch.sql`

**Changes:**
1. Drop and recreate `payment_gateways.provider` check constraint: `'selcom'` → `'azampay'`
2. Drop and recreate `gateway_orders.provider` check constraint: `'selcom'` → `'azampay'`
3. Update existing `payment_gateways` rows: `provider = 'azampay'` (credential re-entry required)
4. Update existing `gateway_orders` rows: historical Selcom orders become inert audit records (status set to `'expired'` if still pending/processing)
5. Recreate `create_gateway_order()` function: INSERT uses `'azampay'` instead of `'selcom'`
6. Add `payment_gateways` columns for AzamPay: `app_name`, `client_id`, `client_secret`, `api_key` (replacing `vendor_id` semantically)

### Historical Data Safety
- **No existing `payment_gateways` rows in production** (feature gated behind `ONLINE_PAYMENTS_ENABLED=off`)
- **No real financial transactions** via Selcom (sandbox-only, never enabled)
- Pending/processing orders (if any test data) will be marked `'expired'` with a reason
- All gateway_events remain immutable — no deletions

---

## 5. Environment Variables

### Remove
- None (Selcom credentials were stored in `payment_gateways` table, not env vars)

### Add
```
AZAMPAY_APP_NAME=         # AzamPay application name
AZAMPAY_CLIENT_ID=        # OAuth client ID
AZAMPAY_CLIENT_SECRET=    # OAuth client secret (encrypted at rest)
AZAMPAY_API_KEY=          # API key (encrypted at rest)
AZAMPAY_ENVIRONMENT=sandbox  # 'sandbox' or 'production'
```

### Keep
```
ONLINE_PAYMENTS_ENABLED=off
ONLINE_PAYMENTS_PILOT_SCHOOL=
PAYMENT_SECRET_KEY=       # AES-256-GCM key for secret-box (provider-neutral)
```

---

## 6. Implementation Order

1. **Remove** `selcom.ts` and Selcom webhook route
2. **Remove** `selcom-apigw-client` from package.json
3. **Create** `src/lib/payments/azampay/` with client, config, types
4. **Rewrite** `gateway.ts` with AzamPay config
5. **Rewrite** `webhook.ts` with AzamPay verification
6. **Create** new AzamPay webhook API route
7. **Rewrite** online payment actions with AzamPay calls
8. **Rewrite** settings/payments page and actions
9. **Update** i18n strings
10. **Update** flags, env.example, docs
11. **Create** forward database migration
12. **Update** tests
13. **Verify** no Selcom references remain (grep)
