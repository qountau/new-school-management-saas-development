# AzamPay API Contract — Verified

**Last verified:** 2026-11-30
**Official docs:** https://developerdocs.azampay.co.tz/
**Sources:** Official developer docs, flexcodelabs/azampay (Node.js SDK), trixa-tz/azampay (Dart SDK), Golang-Tanzania/azampay (Go SDK)

---

## 1. Hosts

| Environment | Auth (Token) | API (Checkout/Status) |
|---|---|---|
| **Sandbox** | `https://authenticator-sandbox.azampay.co.tz` | `https://sandbox.azampay.co.tz` |
| **Production** | `https://authenticator.azampay.co.tz` | `https://checkout.azampay.co.tz` |

### Environment selection and credential boundaries

School payments use exactly `AZAMPAY_ENVIRONMENT=sandbox|production`; `AZAMPAY_ENV` is not supported. When online payments are enabled, a missing or invalid canonical value fails readiness and gateway construction instead of silently selecting sandbox. Keep `sandbox` explicit until an authorized sandbox transaction passes—never set `production` to clear readiness.

Each school's client ID, client secret and API key are encrypted in its `payment_gateways` row. They are not read from project-level `AZAMPAY_CLIENT_ID`, `AZAMPAY_CLIENT_SECRET` or `AZAMPAY_API_KEY`. `AZAMPAY_APP_NAME` is the only project-level school client label. Platform subscription billing is a separate trust boundary using only `PLATFORM_AZAMPAY_*`; never copy school gateway credentials into those variables.

Host allowlisting, mock HTTP and database settlement tests are repository evidence, not real-provider acceptance. An authorized sandbox acceptance must record non-secret transaction/reference IDs, exact amount/currency, polling outcome and idempotent duplicate result without logging access tokens or credentials.

## 2. Authentication — Generate Token

**Endpoint:** `POST {authHost}/AppRegistration/GenerateToken`

**Request body (JSON):**
```json
{
  "appName": "string",
  "clientId": "string",
  "clientSecret": "string"
}
```
- Content-Type: `application/json`
- No API key in the body. No `grant_type` field.

**Success response:**
```json
{
  "data": {
    "accessToken": "string",
    "expire": "2026-11-30T18:00:00Z"
  },
  "success": true,
  "message": "string",
  "code": "number|string",
  "statusCode": 200
}
```
- `expire` is an ISO 8601 datetime string, NOT a number of seconds.
- Cache the token until `expire` minus a 30-60 second safety margin.

**Failure:** HTTP 401/400 with error details.

## 3. MNO (Mobile Money) Checkout

**Endpoint:** `POST {apiHost}/azampay/mno/checkout`

**Headers:**
```
Content-Type: application/json
Authorization: Bearer {accessToken}
X-API-Key: {apiKey}
```

**Request body:**
```json
{
  "accountNumber": "255712345678",
  "amount": 1000,
  "currency": "TZS",
  "provider": "Airtel",
  "externalId": "unique-reference-max-128-chars",
  "additionalProperties": {}
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `accountNumber` | string | ✅ | Customer mobile number, country-code prefixed (255… for Tanzania). No leading `+`. |
| `amount` | number | ✅ | Amount in whole currency units (e.g. 1000 for TZS 1,000). |
| `currency` | string | ✅ | ISO 4217 code. Currently only `"TZS"` supported. |
| `provider` | string | ✅ | Mobile operator. Enum: `Airtel`, `Tigo`, `Halopesa`, `Azampesa`, `Mpesa`. |
| `externalId` | string | ✅ | Unique reference from your system. Max 128 ASCII chars. Used for de-duplication. |
| `additionalProperties` | object | ❌ | Optional passthrough metadata. |

**⚠️ IMPORTANT: No `callback_url` or `return_url` fields.** AzamPay MNO checkout does NOT support webhook callbacks. Status must be polled.

**Success response:**
```json
{
  "success": true,
  "transactionId": "string",
  "message": "string"
}
```

**Failure response:**
```json
{
  "success": false,
  "message": "string",
  "errors": { ... }
}
```

## 4. Bank Checkout

**Endpoint:** `POST {apiHost}/azampay/bank/checkout`

**Headers:** Same as MNO checkout (Bearer + X-API-Key).

**Request body:**
```json
{
  "merchantAccountNumber": "string",
  "merchantMobileNumber": "string",
  "merchantName": "string",
  "amount": 5000,
  "currencyCode": "TZS",
  "provider": "CRDB",
  "otp": "123456",
  "referenceId": "unique-reference",
  "additionalProperties": {}
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `merchantAccountNumber` | string | ✅ | Merchant bank account number |
| `merchantMobileNumber` | string | ✅ | Customer phone number |
| `merchantName` | string | ❌ | Customer name |
| `amount` | number | ✅ | Amount |
| `currencyCode` | string | ✅ | `"TZS"` |
| `provider` | string | ✅ | Enum: `CRDB`, `NMB` |
| `otp` | string | ✅ | One-time password from `generateCrdbOtp` / `generateNmbOtp` |
| `referenceId` | string | ✅ | Unique reference, max 128 chars |

**Status:** DISABLED in Shule Desk until OTP generation flow is implemented and tested.

## 5. Transaction Status

**Endpoint:** `GET {apiHost}/azampay/gettransactionstatus?pgReferenceId={id}&bankName={name}`

**Headers:** Same as MNO checkout.

| Query Param | Required | Description |
|---|---|---|
| `pgReferenceId` | ✅ | Transaction ID from checkout or disbursement response |
| `bankName` | ✅ | The MNO/bank name used (e.g. "Airtel", "Tigo", "CRDB") |

**Note:** This endpoint is primarily documented for disbursement status. For MNO checkout, the `transactionId` from the checkout response is the `pgReferenceId`, and the `provider` name is the `bankName`.

## 6. No Cancel Endpoint

AzamPay does **NOT** provide a documented transaction cancellation API. Once a checkout is initiated, it cannot be programmatically cancelled through AzamPay. The payer must simply not approve the USSD prompt.

## 7. No Webhook Callbacks for MNO Checkout

AzamPay MNO checkout does **NOT** support `callback_url`. Payment completion must be verified by:
1. Polling the transaction status endpoint
2. Using the hosted checkout page (PostCheckout) which may support callbacks

## 8. Supported Payment Methods (Tanzania)

### Mobile Money (Verified)
| Provider | Code | Status |
|---|---|---|
| Airtel Money | `Airtel` | ✅ Enabled |
| Tigo Pesa | `Tigo` | ✅ Enabled |
| Halopesa | `Halopesa` | ✅ Enabled |
| AzamPesa | `Azampesa` | ✅ Enabled |
| M-Pesa (Vodacom) | `Mpesa` | ✅ Enabled |

### Bank (Disabled — pending OTP flow)
| Provider | Code | Status |
|---|---|---|
| CRDB Bank | `CRDB` | ❌ Disabled |
| NMB Bank | `NMB` | ❌ Disabled |

## 9. Merchant Account Model

- **Single merchant account:** AzamPay issues one merchant account per application registration.
- **No sub-merchant support:** There is no documented sub-merchant or split-settlement API.
- **Settlement:** All payments settle to the merchant's AzamPay account. The merchant (Shule Desk platform operator) is responsible for distributing funds to individual schools.
- **Gateway fees:** Borne by the merchant account holder.

## 10. Phone Number Format

- Must include country code WITHOUT the `+` prefix
- Tanzania: `255` followed by 9-digit number (e.g. `255712345678`)
- Our `normalizeToE164()` returns `+255712345678` — we must strip the leading `+` before sending to AzamPay
