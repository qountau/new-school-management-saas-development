# ShuleDesk architecture and dependency map

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

Verified against branch `arena/3d0426f8-new-school-management-saas-dev`, base commit `5ddef9bf9abefb0f29ef463c22f1bc081991191b`, on 2026-12-02.

## Runtime layers

| Layer | Primary paths | Security / dependency boundary |
|---|---|---|
| Next.js UI and Server Actions | `src/app/(app)`, `src/app/(auth)`, `src/app/platform` | Calls DAL or narrow server libraries; school IDs from forms are re-authorized under RLS. |
| Session authentication | `src/lib/auth.ts`, `src/proxy.ts`, `src/app/auth/callback/route.ts` | Supabase SSR in Production; `getUser()` validates sessions. Local scrypt mode is refused in Production. |
| Request context / authorization | `src/lib/context.ts`, `src/dal/guard.ts` | Resolves `auth.uid()`, active memberships, roles and permissions; platform-admin and school duties remain separate. |
| Restricted database access | `src/lib/db.ts`, `src/db/index.ts` | Transaction-local `SET LOCAL ROLE`, JWT subject/role settings, role capability validation, pooled-state isolation. |
| DAL | `src/dal/*.ts` | Parameterized SQL under `withUser`; RLS is the final tenant boundary. |
| Database schema / finance source of truth | `db/migrations/*.sql` | PostgreSQL constraints, RLS, security-definer functions, row locks, idempotency keys, immutable financial records. |
| School payments | `src/app/(app)/finance/payments/online/actions.ts`, `src/lib/payments/webhook.ts`, `src/lib/payments/azampay/*` | Provider status is independently verified; one-time settlement token binds school/order/amount/currency/IDs/domain. |
| Platform subscription payments | `src/app/api/payments/platform/*`, `src/lib/payments/platform-settlement.ts`, `platform-reconcile-core.ts` | Separate tables, credentials, settlement domain and receipts; late payments enter review. |
| SMS | `src/lib/sms/*`, `src/app/api/cron/sms` | Outbox claim/report procedures and provider adapter. Live Beem delivery remains externally unverified. |
| Private storage | `src/dal/files.ts`, `src/lib/storage/*`, `src/app/api/cron/r2-cleanup` | Tenant-prefixed keys, signed intents, short-lived URLs, RLS metadata, paginated safe cleanup. |
| Scheduled work | `src/app/api/cron/*`, `vercel.json`, `.github/workflows/reconcile-payments.yml` | Bearer `CRON_SECRET`, idempotent DB procedures/leases; GitHub scheduler supplies five-minute reconciliation on Hobby hosting. |
| Verification / release gate | `tests`, `scripts/check-rls.mjs`, `scripts/audit-rls-writes.mjs`, `.github/workflows/ci.yml` | Fresh/upgrade migrations, unit/DB/storage suites, role checks, history secret scan, npm audit and build. |

## Financial dependency chains

### School fee settlement

`createOnlineOrderAction` → `create_gateway_order` → AzamPay MNO checkout → polling `transactionStatus` → exact amount/currency/identifier validation → `settlement_service.issue_settlement_token` → authenticated `settle_verified_gateway_order` → `sync_gateway_order` / `record_payment` → payment allocation + receipt + immutable audit state.

Closed, mismatched, late or unverifiable charges go to `unmatched_payments`; they do not mark invoices paid.

### Platform subscription settlement

`create_platform_checkout` → AzamPay MNO checkout → `next_check_at` queue → `claim_platform_orders_for_reconciliation` → provider verification → domain-bound token → `settle_verified_platform_order` → `_platform_apply_payment` → platform payment + platform receipt + invoice paid + subscription renewal. School-fee tables are not touched.

Manual/bank platform payment is platform-admin-only. A school member cannot extend their own SaaS subscription.

## Elevated database boundaries

- `settlement_service` (NOLOGIN): token issuance, unmatched recording, reconciliation claim/result, redacted checkout events, non-paid provider status transitions.
- `maintenance_service` (NOLOGIN): platform automation identity lookup, hashed login-throttle state, storage-cleanup audit records.
- `authenticated`: ordinary request role, subject to RLS; direct writes to settlement order/event tables are revoked.
- Migration/connection owner: may assume service roles; application request paths do not use owner privileges as authorization.

All role changes are transaction-local. Service functions revoke `PUBLIC`/`anon`/`authenticated` execution unless explicitly intended.

## Client-controlled identifiers

School, student, invoice, order, file and membership identifiers enter through Server Actions/API routes. DAL queries include expected IDs for usability, but authorization is enforced again by RLS or a security-definer function that checks `auth.uid()`, membership and permission. Payment settlement additionally binds all financial/provider attributes in a single-use database token.

## Tests mapped to risk

- Tenant, guardian revocation, platform separation and finance invariants: `tests/db/security.test.mjs`, `rls-hardening.test.mjs`, `online-payments.test.mjs`, `platform-settlement.test.mjs`.
- Fee calculations and billing history: fee engine and billing DB tests plus calculator unit tests.
- Storage isolation/signing/delete: `tests/storage/files-storage.test.mjs`.
- Cleanup retention/pagination: `tests/unit/storage-cleanup.test.mjs`.
- Migration uniqueness/upgrade/idempotency: `tests/unit/migrations.test.mjs`, `scripts/verify-migration-upgrade.mjs`.
- Exact gateway amount conversion: `tests/unit/money.test.mjs`.

## External boundaries not verified here

Live Supabase project behavior, AzamPay sandbox transactions, Beem delivery, Cloudflare R2 sandbox cleanup, Vercel Preview behavior, GitHub scheduled-run execution and production backup restore require owner credentials/infrastructure and are not represented as passed.
