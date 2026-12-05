# ShuleDesk Feature Preservation Register

**Baseline:** `34efb1d524fc95f8566df4118aba4279206d9072` (65 immutable migrations); branch adds forward-only migrations 66–67
**Purpose:** prevent security and reliability remediation from removing or silently changing working product behavior.

Every issue review must identify affected rows below, execute the listed protection where relevant, and record intentional behavior changes in `ENGINEERING_DECISIONS.md`.

| Feature | Principal modules / data | Existing protection to preserve | Required regression evidence when touched |
|---|---|---|---|
| Registration and onboarding | Better Auth, `auth.users`, onboarding actions, `register_school` | Auth HTTP/lifecycle, onboarding-policy unit/DB/E2E | Registration, verification, school creation, duplicate/non-enumerating failures |
| Multi-school membership and switching | context, memberships, roles, selected-school cookie | RLS/security DB tests, role E2E | Forged cookie/ID, inactive membership, two-school pooled concurrency |
| Platform administration | `src/app/platform`, platform DAL/functions | platform unit/DB/E2E and MFA browser | School user denial, MFA/reauth, audit attribution |
| Roles and custom permissions | permissions, membership roles, permission functions | catalogue unit/DB and authorization E2E | Delegation ceiling, forged role, inactive membership |
| Better Auth lifecycle | `better_auth` schema, auth route/config, mail | auth schema/readiness/lifecycle/HTTP suites | Registration, login, verification, recovery, expiry, revocation, MFA/replay, lockout |
| Students and enrollment | students DAL/actions/tables | student/RLS/onboarding and browser fixtures | Cross-school IDs, enrollment integrity, admission uniqueness |
| Guardians and portals | guardian links/invitations/claims | guardian unit, RLS DB and role E2E | Wrong account, replay, unlinked child, revoke/restore |
| Staff onboarding | join/review actions and SQL functions | staff unit/DB and role browser | Permission, rejection contract, duplicate/review races |
| Academic years and terms | academics DAL/actions, migrations 57/58 | academic unit/DB/E2E | Parent date edits, one-current invariants and two-connection concurrency |
| Classes, streams, subjects and assignments | academic/timetable tables and DAL | academic workflow DB/E2E | Composite school relationships and teacher assignment |
| Timetable | timetable DAL/actions and migration 58 | focused academic PostgreSQL suite | Half-open intervals, adjacency, teacher/room/class/stream, time-only update, concurrency |
| Attendance | attendance DAL/actions | attendance/exams browser | Authorized write, durable notes, cross-school denial |
| Exams, marks and results | exams DAL/actions/functions | academic unit/DB and browser | Atomic mark entry, approval and student isolation |
| Fees and invoices | finance DAL/actions/functions | fee engine/billing DB and finance E2E | Issued-history immutability, generation and balances |
| Payments, receipts and allocations | payment routes/libs/functions | payment unit/DB and finance E2E | Exact provider evidence, partial/multiple allocation, idempotency and concurrent settlement |
| Reversals/reconciliation/unmatched | finance/payment workers and tables | platform/unmatched/reconcile unit/DB/E2E | Immutable evidence, restored balance, retained allocation history, late/duplicate provider results |
| Subscription and school restrictions | subscription DAL/platform billing | subscription unit, billing/platform DB/E2E | Read versus checkout permission and school isolation |
| Announcements/notifications/SMS | communication DAL, Beem/outbox/cron | communication E2E and SMS DB | Tenant ownership, opt-in/config, bounded retry and no duplicate blind send |
| Email delivery | mail config/transport/auth flows | mail unit/auth tests | TLS, timeout, redaction, non-enumeration and truthful delivery state |
| Reports and CSV | report DAL/actions | RLS and browser workflow coverage | Tenant filtering, permission, bounded export and formula safety |
| Private files and R2 | file DAL/routes/storage libs/cleanup | storage unit/integration/DB/E2E | Forged/cross-school ID, signed expiry, metadata binding, deletion races |
| Audit and support | audit functions, support DAL/actions | support DB/E2E | Immutable attribution, tenant/platform provenance |
| Background automation | cron routes/libs, GitHub workflow, Vercel declarations | worker/reconcile/storage/SMS tests and CI contracts | Auth, lease, overlap, crash recovery, budgets and idempotency |
| PWA and responsive UI | manifest/icons/App Router UI | production build and Chromium acceptance | Build/install assets, keyboard/accessibility and responsive critical flows |

## Preservation rules

1. No feature may be removed to resolve a test or configuration failure.
2. Security-sensitive behavior changes require a recorded decision and negative regression test.
3. Existing migrations are immutable. Migrations 66–67 are forward-only guardian-communication and quota-integrity corrections; Section 1 adds candidate migrations 68–73 for tenant authorization and SMS delivery. Verify deployed function drift before applying migration 68. Historical inventories remain audit chronology.
4. Application checks and PostgreSQL enforcement remain independent boundaries.
5. Provider doubles prove code behavior only; owner-controlled real-provider acceptance remains separate.