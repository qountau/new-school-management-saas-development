# Merge Guide: Phases 1–4 (AzamPay + Fee Engine + Invoicing + SaaS Billing)

## Quick Start

```bash
# 1. Copy all files from this package into your project root:
cp -r /path/to/this/package/* /path/to/your/shule-desk/

# 2. Delete the old Selcom files (Phase 1):
rm -f src/app/api/payments/selcom/webhook/route.ts
rm -f src/lib/payments/selcom.ts

# 3. Install dependencies (removes selcom-apigw-client):
npm install

# 4. Run database migrations in order:
supabase db push
# or manually:
psql -f supabase/migrations/20261130000001_azampay_provider_switch.sql
psql -f supabase/migrations/20261130000002_advanced_fee_engine.sql
psql -f supabase/migrations/20261130000003_phase3_reminders.sql
psql -f supabase/migrations/20261130000004_platform_subscription_billing.sql

# 5. Run tests:
node --test tests/unit/azampay-client.test.mjs
node --test tests/unit/fee-calculator.test.mjs
node --test tests/unit/phase3-reminders.test.mjs
node --test tests/unit/phase4-platform-billing.test.mjs

# 6. Deploy:
vercel --prod
```

---

## Files Included (complete inventory)

### Phase 1: AzamPay Integration (Remove Selcom)

#### NEW files (copy to project):
| File | Purpose |
|---|---|
| `src/lib/payments/azampay/client.ts` | AzamPay API client (token auth, MNO checkout, status polling) |
| `src/lib/payments/azampay/config.ts` | Type definitions for AzamPay config and MNO providers |
| `src/lib/payments/azampay/types.ts` | Request/response types, status mapping, amount extraction |
| `src/app/api/payments/azampay/webhook/route.ts` | Webhook handler for school fee AzamPay callbacks |
| `supabase/migrations/20261130000001_azampay_provider_switch.sql` | DB migration: switches provider from selcom to azampay |
| `docs/payments/AZAMPAY_API_CONTRACT.md` | Verified API contract documentation |
| `tests/unit/azampay-client.test.mjs` | 18 unit tests for AzamPay client |
| `PHASE1_COMPLETION_REPORT.md` | Phase 1 completion report |
| `STAGE1_REMOVAL_INVENTORY.md` | Selcom removal inventory |

#### MODIFIED files (overwrite existing):
| File | What changed |
|---|---|
| `src/lib/payments/gateway.ts` | Added AzamPay provider support, removed Selcom references |
| `src/lib/payments/webhook.ts` | Updated webhook processing for AzamPay |
| `src/app/(app)/finance/payments/online/actions.ts` | Switched from Selcom to AzamPay checkout flow |
| `src/app/(app)/finance/payments/online/new/page.tsx` | Updated UI for AzamPay MNO selection |
| `src/app/(app)/settings/payments/actions.ts` | Updated gateway config for AzamPay |
| `src/app/(app)/settings/payments/page.tsx` | Updated settings UI for AzamPay |
| `src/lib/flags.ts` | Updated feature flags (removed Selcom) |
| `src/lib/i18n/payments.ts` | Updated payment i18n strings |
| `tests/db/online-payments.test.mjs` | Updated tests for AzamPay |
| `.env.example` | Added AZAMPAY_* env var examples, removed SELCOM_* |
| `docs/STATUS.md` | Updated project status |
| `package.json` | Removed `selcom-apigw-client` dependency |

#### DELETED files (remove from project):
| File | Reason |
|---|---|
| `src/app/api/payments/selcom/webhook/route.ts` | Selcom removed |
| `src/lib/payments/selcom.ts` | Selcom removed |

---

### Phase 2: Advanced Fee Engine

#### NEW files:
| File | Purpose |
|---|---|
| `supabase/migrations/20261130000002_advanced_fee_engine.sql` | 7 new tables: fee_schedules, fee_discounts, late_fee_rules, sibling_discounts, waiver_policies, invoice_fee_lines, fee_waivers |
| `src/lib/fee-calculator.ts` | TypeScript fee calculation engine |
| `docs/finance/ADVANCED_FEE_ENGINE_DESIGN.md` | Design documentation |
| `tests/unit/fee-calculator.test.mjs` | 19 unit tests |
| `PHASE2_COMPLETION_REPORT.md` | Phase 2 completion report |

---

### Phase 3: Automated Invoicing & Fee Reminders

#### NEW files:
| File | Purpose |
|---|---|
| `supabase/migrations/20261130000003_phase3_reminders.sql` | Reminder engine: tables, functions, defaults, RLS |
| `src/app/api/cron/reminders/route.ts` | Reminder generation cron endpoint |
| `tests/unit/phase3-reminders.test.mjs` | 31 unit tests |
| `PHASE3_COMPLETION_REPORT.md` | Phase 3 completion report |

#### MODIFIED files:
| File | What changed |
|---|---|
| `src/app/api/cron/invoices/route.ts` | Updated to use `run_auto_invoicing_tracked()` |
| `vercel.json` | Added invoice cron `0 3 * * *` and reminder cron `30 3 * * *` |

---

### Phase 4: SaaS Subscription Billing

#### NEW files:
| File | Purpose |
|---|---|
| `supabase/migrations/20261130000004_platform_subscription_billing.sql` | Platform billing schema: 5 tables, 6 functions, RLS, triggers |
| `src/app/api/payments/platform/checkout/route.ts` | Platform subscription checkout (uses PLATFORM_AZAMPAY_* creds) |
| `src/app/api/payments/platform/webhook/route.ts` | Platform payment webhook callback handler |
| `tests/unit/phase4-platform-billing.test.mjs` | 36 unit tests |
| `PHASE4_COMPLETION_REPORT.md` | Phase 4 completion report |

---

## Environment Variables

Add these to your `.env` / Vercel dashboard:

### Phase 1: School AzamPay (fee collection)
```env
AZAMPAY_APP_NAME=your-school-app-name
AZAMPAY_CLIENT_ID=from-azampay
AZAMPAY_CLIENT_SECRET=from-azampay
AZAMPAY_API_KEY=from-azampay
AZAMPAY_ENVIRONMENT=sandbox
```

### Phase 3: Cron secrets
```env
CRON_SECRET=your-random-secret-for-cron-auth
```

### Phase 4: Platform AzamPay (subscription billing)
```env
PLATFORM_AZAMPAY_APP_NAME=shule-desk-platform
PLATFORM_AZAMPAY_CLIENT_ID=from-azampay-platform-account
PLATFORM_AZAMPAY_CLIENT_SECRET=from-azampay-platform-account
PLATFORM_AZAMPAY_API_KEY=from-azampay-platform-account
PLATFORM_AZAMPAY_ENVIRONMENT=sandbox
PLATFORM_WEBHOOK_SECRET=your-random-secret
```

---

## Cron Schedules (in vercel.json)

| Path | Schedule (UTC) | Schedule (EAT) | Purpose |
|---|---|---|---|
| `/api/cron/sms` | `0 0 * * *` | 03:00 | SMS outbox dispatch |
| `/api/cron/invoices` | `0 3 * * *` | 06:00 | Auto invoice generation |
| `/api/cron/reminders` | `30 3 * * *` | 06:30 | Fee reminder generation |

---

## Test Results

**104 tests — all passing:**

| Phase | Suite | Tests | Status |
|---|---|---|---|
| 1 | AzamPay client | 18 | ✅ |
| 2 | Fee calculator | 19 | ✅ |
| 3 | Reminders | 31 | ✅ |
| 4 | Platform billing | 36 | ✅ |

**TypeScript**: 0 errors (`tsc --noEmit` clean)

---

## Migration Order

Run migrations **in order** — they are numbered and depend on each other:

1. `20261130000001_azampay_provider_switch.sql` — Switches payment provider
2. `20261130000002_advanced_fee_engine.sql` — Adds fee engine tables
3. `20261130000003_phase3_reminders.sql` — Adds reminder engine
4. `20261130000004_platform_subscription_billing.sql` — Adds platform billing

---

## What This Does NOT Do

- ❌ No production deployment (you deploy when ready)
- ❌ No destructive git commands
- ❌ No auto-purge of historical data
- ❌ No automated recurring debits (AzamPay doesn't support them)
- ❌ No destructive suspension or data deletion on non-payment
- ❌ No hidden commissions or convenience fees

---

## Production Readiness Checklist

Before going live:

- [ ] All environment variables set (school + platform AzamPay credentials)
- [ ] Migrations applied to production database
- [ ] Selcom files deleted
- [ ] `npm install` run (removes selcom-apigw-client)
- [ ] Tests passing locally
- [ ] Vercel cron schedules verified
- [ ] AzamPay sandbox tested end-to-end
- [ ] Platform AzamPay credentials obtained from AzamPay
- [ ] Webhook secrets configured
- [ ] SSL/TLS verified on production domain
