# Phase 1 Completion Report — AzamPay Payment Integration

**Date:** 2026-11-30
**Repository:** qountau/new-school-management-saas-development
**Branch:** master (working copy)

---

## 1. Audit Findings — 12 Critical Errors Fixed

The original implementation had **12 critical errors** that would have caused every payment to fail in production:

| # | Error | Before (Wrong) | After (Verified Correct) |
|---|---|---|---|
| 1 | Token endpoint path | `/auth/token` | `/AppRegistration/GenerateToken` |
| 2 | Token request body | `grant_type`, `client_id`, `client_secret` (form-encoded) | `{ appName, clientId, clientSecret }` (JSON) |
| 3 | Token response parsing | `access_token`, `expires_in` (number) | `data.accessToken`, `data.expire` (ISO datetime) |
| 4 | MNO checkout endpoint | `/api/checkout/mno` | `/azampay/mno/checkout` |
| 5 | MNO checkout fields | `merchant_reference`, `customer_phone`, `callback_url` | `externalId`, `accountNumber`, NO callback_url |
| 6 | Missing `provider` field | Not included | **Required**: `Airtel`, `Tigo`, `Halopesa`, `Azampesa`, `Mpesa` |
| 7 | MNO checkout response | `transaction_id`, `status`, `checkout_url` | `{ success, transactionId, message }` |
| 8 | Bank checkout endpoint | `/api/checkout/bank` | `/azampay/bank/checkout` (DISABLED — pending OTP flow) |
| 9 | Status endpoint | `GET /api/transaction/status` | `GET /azampay/gettransactionstatus?pgReferenceId=X&bankName=Y` |
| 10 | Cancel endpoint | `/api/transaction/cancel` | **DOES NOT EXIST** — local-only cancellation |
| 11 | Auth headers | `Authorization`, `X-API-Key`, `X-App-Name` | `Authorization: Bearer`, `X-API-Key` only |
| 12 | Webhook architecture | Callback-based (callback_url in request) | **POLLING-BASED** — AzamPay MNO has NO webhook callbacks |

---

## 2. Verified API Contract

**Documented in:** `docs/payments/AZAMPAY_API_CONTRACT.md`

**Sources verified:**
- Official developer docs: developerdocs.azampay.co.tz
- flexcodelabs/azampay (Node.js SDK) — source code
- trixa-tz/azampay (Dart SDK) — source code with endpoint documentation
- Golang-Tanzania/azampay (Go SDK) — constants and types

### Key Contract Points

| Endpoint | Method | URL (Sandbox) |
|---|---|---|
| Token | POST | `https://authenticator-sandbox.azampay.co.tz/AppRegistration/GenerateToken` |
| MNO Checkout | POST | `https://sandbox.azampay.co.tz/azampay/mno/checkout` |
| Transaction Status | GET | `https://sandbox.azampay.co.tz/azampay/gettransactionstatus?pgReferenceId=X&bankName=Y` |
| Bank Checkout | POST | `https://sandbox.azampay.co.tz/azampay/bank/checkout` (DISABLED) |

---

## 3. Files Corrected/Created

### New Files
| File | Purpose |
|---|---|
| `docs/payments/AZAMPAY_API_CONTRACT.md` | Verified API contract documentation |
| `tests/unit/azampay-client.test.mjs` | 18 mock-HTTP tests (all passing) |

### Rewritten Files
| File | Changes |
|---|---|
| `src/lib/payments/azampay/config.ts` | Correct endpoints, paths, provider enums, phone format helper |
| `src/lib/payments/azampay/types.ts` | Correct request/response types matching actual API |
| `src/lib/payments/azampay/client.ts` | Correct token flow, MNO checkout, status lookup, connectivity test |
| `src/lib/payments/gateway.ts` | Updated config mapping |
| `src/lib/payments/webhook.ts` | Converted to server-side verification handler (polling-based) |
| `src/app/api/payments/azampay/webhook/route.ts` | Reserved for future hosted checkout callbacks |
| `src/app/(app)/finance/payments/online/actions.ts` | Provider selection, correct checkout flow, safe USSD re-push, correct status sync |
| `src/app/(app)/finance/payments/online/new/page.tsx` | Provider dropdown (5 MNOs) |
| `src/lib/i18n/payments.ts` | Added provider field strings (EN + SW) |

---

## 4. Flow Risks Fixed

### Connection Test
- **Before:** Treated 404 from fake status lookup as "credentials valid"
- **After:** Actually generates a token — proves appName + clientId + clientSecret work

### Checkout Without Configuration
- **Before:** Created confusing pending orders when credentials were missing
- **After:** Checks `secrets?.is_active` BEFORE creating the order; returns clear error

### Repeated USSD Prompts
- **Before:** Re-initiated checkout with a new call (potential double-charge risk)
- **After:** Re-sends with the SAME `externalId` — AzamPay de-duplicates by externalId

### Cancellation
- **Before:** Called non-existent cancel API, then marked locally cancelled
- **After:** Documents that AzamPay has NO cancel API; marks locally cancelled only; if payment arrives after cancellation, `sync_gateway_order` will NOT settle it (monotonic state)

### Duplicate Callbacks
- **Before:** Webhook architecture assumed (doesn't exist for MNO)
- **After:** Polling-based; `sync_gateway_order` is idempotent via `pg_advisory_xact_lock` and early-return on paid orders

### Out-of-Order Callbacks
- **Before:** Not addressed
- **After:** `sync_gateway_order` only transitions from `pending`/`processing` — paid orders cannot regress

---

## 5. Merchant Account Model

- **Single merchant account:** AzamPay issues one merchant per application registration
- **No sub-merchant/split-settlement API** documented
- **Settlement:** All school fee payments settle to the platform merchant's AzamPay account
- **Gateway fees:** Borne by the merchant account holder (Shule Desk platform operator)
- **Fund distribution:** Platform operator must distribute to schools manually or via separate mechanism
- **Shule Desk subscription revenue:** Separated from school-fee flow (Phase 4)

---

## 6. Supported Payment Methods

### ✅ Enabled — Mobile Money (5 providers)
| Provider | Code | Verified |
|---|---|---|
| Airtel Money | `Airtel` | ✅ |
| Tigo Pesa | `Tigo` | ✅ |
| Halotesa | `Halopesa` | ✅ |
| AzamPesa | `Azampesa` | ✅ |
| M-Pesa (Vodacom) | `Mpesa` | ✅ |

### ❌ Disabled — Bank (2 providers)
| Provider | Code | Reason |
|---|---|---|
| CRDB Bank | `CRDB` | Requires OTP generation flow (not yet built) |
| NMB Bank | `NMB` | Requires OTP generation flow (not yet built) |

---

## 7. Test Results

### Unit Tests: 18/18 PASS
```
# tests 18
# suites 2
# pass 18
# fail 0
```

### TypeScript: 0 errors
### ESLint: 0 warnings, 0 errors

### Database Tests (existing, preserved)
- Gate check (online_payments_enabled system setting)
- Balance validation (order cannot exceed outstanding)
- Idempotent settlement (duplicate sync returns same payment)
- Secret column constraints (AES-256-GCM ciphertext fits)
- Settlement fallback (initiator removed → fallback to active member)

---

## 8. Feature Control

- ✅ Online payments gated behind `ONLINE_PAYMENTS_ENABLED=on` (currently `off`)
- ✅ Pilot-school protection via `ONLINE_PAYMENTS_PILOT_SCHOOL`
- ✅ Production environment NOT activated
- ✅ Bank checkout DISABLED until OTP flow is built and tested

---

## 9. Unresolved Risks

| Risk | Severity | Mitigation |
|---|---|---|
| No webhook for MNO — relies on polling | Medium | StatusPoller component auto-refreshes; staff can manually sync; future: background cron |
| Single merchant account — no per-school settlement | Medium | Platform operator distributes funds; document clearly |
| Transaction status endpoint may be for disbursements only | Low | SDKs use it for checkout status too; verify with sandbox test |
| Cancelled orders may still receive payment | Low | `sync_gateway_order` won't settle cancelled orders; unmatched payments flagged for reconciliation |
| Production hosts not yet tested | Medium | Verified against 4 SDKs; test with sandbox first |

---

## 10. Sandbox Testing Required (Owner Action)

Before enabling online payments, the owner must:

1. **Set credentials** in the Vercel environment or `.env.local`:
   - `AZAMPAY_APP_NAME`, `AZAMPAY_CLIENT_ID`, `AZAMPAY_CLIENT_SECRET`, `AZAMPAY_API_KEY`
   - `AZAMPAY_ENVIRONMENT=sandbox`
   - `PAYMENT_SECRET_KEY` (for secret encryption)

2. **Configure gateway** in school settings (Settings → Online Payments)

3. **Run the migration**: `npm run migrate`

4. **Test one complete payment**:
   - Enable feature flag: `ONLINE_PAYMENTS_ENABLED=on`
   - Create a test invoice
   - Initiate MNO checkout with a sandbox phone number
   - Approve the USSD prompt
   - Sync status and verify settlement
   - Confirm receipt issuance and balance update

5. **Document evidence** of the successful sandbox payment

---

## 11. What Was NOT Built (By Design)

- Advanced fee engine (Stage 6)
- Automatic invoice generation improvements (Stage 7)
- Parent/student self-service billing (Stage 8)
- Reports and reminders (Stage 9)
- SaaS platform subscription billing (Stage 10)
- Bank checkout OTP flow
- Background cron for status polling (manual sync works for now)
