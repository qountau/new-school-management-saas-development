> **Current audit status — 3 December 2026**
>
> Audited `master` is `908720132bf1aa4f1988140ae0768cc69735a5e1`, the merge commit for PR #11 (head `de01ea1b5a3057c4613cf54a4a23f80ad26194f1`, merged `2026-12-03T05:11:04Z`). PR run `47040334009` and post-merge master run `47040708580` failed Production browser acceptance and `Required checks`; PR #11 has no formal review submissions. The repository rulesets API returned an empty list and classic branch-protection access returned HTTP 403, which is inconclusive rather than proof of absent protection. PR #12 is the unmerged remediation PR. The current implementation head before this documentation reconciliation is `40b33ddc96cf31bb8e7cd97e42298e38def4da10`; exact-final hosted evidence is pending. QA-002, DOC-004, GOV-002, independent review, two unchanged-head passes, and all owner-controlled Production/provider gates remain open. Decision: **NOT READY**.

# ShuleDesk current architecture and dependency map

## Current acceptance architecture

Production-browser CI now builds once through Playwright's managed server command, runs `next start` on loopback HTTP `127.0.0.1:3101`, and exposes Chromium-facing `https://127.0.0.1:3100` through an ephemeral TLS reverse proxy. The proxy preserves external Host and forwards HTTPS protocol/port. `APP_URL` and Playwright `baseURL` are identical. Better Auth production HTTPS enforcement and Secure cookies are unchanged.

Staff review now follows native form → Next server action → `requireSchool("members.manage")` → restricted `withUser` transaction → `review_staff_registration` → canonical membership/role/audit writes → path revalidation. No browser-to-database path or owner connection exists.

CI mandatory gates are independent: Quality, Database and identity, Production browser acceptance, Security and repository policy, and Production build. `Required checks` evaluates all results under `always()` and fails closed.

Verified from exact merged `master` commit `a19b2b769dafcedbd873537b155366e372a0fef2` (PR #7) on 2026-12-02. This document replaces its historical Supabase-era content; the architecture remains Neon PostgreSQL plus self-managed Better Auth.

## Runtime layers

| Layer | Primary paths | Enforcement boundary |
|---|---|---|
| Next.js App Router UI/actions | `src/app/**` | Server actions validate input and require user/school/platform context; UI visibility is never the sole authorization control. |
| Better Auth | `src/lib/better-auth.ts`, `src/db/auth.ts`, `src/app/api/auth/[...all]` | Dedicated direct `better_auth_runtime` login, exact schema contract, email verification, recovery, sessions and MFA. |
| Request context | `src/lib/context.ts`, `src/proxy.ts` | Resolves Better Auth session to `auth.users`, active school memberships, canonical role keys/permissions and platform-admin status. |
| Application database | `src/db/index.ts`, `src/lib/db.ts` | Pooled app connection enters restricted `authenticated` role and transaction-local subject; no owner credential is used for request authorization. |
| DAL/business actions | `src/dal/**`, route/action modules | Parameterized SQL under `withUser`; explicit permission checks plus PostgreSQL RLS/security-definer guards. |
| Canonical schema | `db/migrations/*.sql` | 55 forward migrations; constraints, composite tenant keys, RLS, safe security-definer functions, grants and audit records. |
| Private storage | `src/dal/files.ts`, `src/lib/storage/**` | Reservation/quota, tenant-prefixed keys, checksum/metadata confirmation, short-lived signed URLs, durable deletion/retry and read-only dry-run. |
| School payments | `src/lib/payments/gateway.ts`, `src/lib/payments/webhook.ts`, school payment routes | Per-school encrypted credentials, explicit environment, exact provider evidence and domain-bound one-time settlement token. |
| Platform billing | `src/lib/payments/platform-*`, platform payment routes | Separate credentials/tables/token domain, leased reconciliation and late-payment review. |
| Messaging | `src/lib/mail.ts`, `src/lib/sms/**` | Strict SMTP readiness; Beem outbox with bounded dispatch/retry. Provider acceptance remains external. |
| Scheduled work | `src/app/api/cron/**`, `vercel.json`, `.github/workflows/reconcile-payments.yml` | Bearer authentication, Node runtime, 60-second route caps, leases/idempotency and five-minute reconciliation workflow. |
| Verification | `tests/**`, `scripts/**`, `.github/workflows/ci.yml` | Unit, auth, DB, storage, browser, migration, RLS/static SQL, secret/history, dependency and production-build gates. |

## Provisioning and identity chains

### School provisioning

`/onboarding` → `registerSchool` server action → `withUser` → `public.register_school()` → authoritative platform-admin/self-service policy → school/settings/main campus/default roles/owner membership/audit in one transaction.

Platform provisioning uses `/platform/schools/new` → platform-admin action → `public.platform_create_school()` → school, canonical owner membership and subscription. Platform status and school tenant authorization remain separate.

### Staff onboarding

`/join` → staff-only request action → `public.request_staff_registration()` → pending request. `/settings/staff-requests` navigation, page and actions require canonical `members.manage`; `public.review_staff_registration()` independently enforces it and creates canonical active `school_memberships` plus `membership_roles` with audit. Migration 55 removed effective legacy `school_members` assumptions. Rejection reasons are trimmed and constrained to 3–300 characters in application and SQL.

### Parent onboarding

Authorized school user creates a student-specific guardian invitation → opaque token returned once while only its hash is stored → `/claim` → `public.claim_guardian_invitation()` → guardian/student/school link plus constrained parent membership. Expiry, revocation, replay, wrong-account and cross-school boundaries are database-enforced; generic staff invite codes never grant parent access.

## Financial chains

### School fee settlement

School checkout action → provider order → AzamPay status verification → exact amount/currency/identifier evidence → school-domain settlement token → atomic gateway-order/payment/allocation/receipt/audit update. Unverifiable or late evidence enters the school unmatched-payment workflow.

### Platform subscription settlement

All active members may read plan/usage data. Only `settings.manage` holders or platform administrators receive the checkout control. The API rechecks authorization and invoice/school binding before provider readiness, while `public.create_platform_checkout()` remains the final independent database boundary. Platform checkout then uses separate provider credentials/order tables → five-minute leased reconciliation → exact provider evidence → platform-domain settlement token → platform payment/receipt/invoice/subscription renewal. It cannot write school-fee settlement state.

## Elevated database roles

- `authenticated`: ordinary request role under RLS.
- `better_auth_runtime`: direct Better Auth schema access only; no business/finance access or role inheritance.
- `settlement_service`: NOLOGIN token/settlement boundary.
- `maintenance_service`: NOLOGIN worker/cleanup boundary.
- Migration owner/direct URL: explicit migration operations only; absent from deployed request source.

All request role changes are transaction-local. Security-definer functions use fixed safe search paths and narrow grants. Production/provider acceptance remains owner-controlled and cannot be inferred from local or CI tests.
