# ShuleDesk Architecture and Dependency Map

**Verified repository baseline:** `34efb1d524fc95f8566df4118aba4279206d9072` (`origin/master`, merged PR #21)
**Inventory:** 65 immutable baseline migrations plus branch migrations 66–67; Better Auth `1.7.29`; Node `22.x`
**Release state:** `REMEDIATION INCOMPLETE — ISSUES REMAIN`

This is the current Phase-0 map. Earlier dated reports remain historical evidence.

## Historical evidence continuity

- PR #7 merged baseline: `a19b2b769dafcedbd873537b155366e372a0fef2`.
- PR #15 merged baseline: `1691ebd494fe693115baa0613a2df9d2c4757861`; tree `d41fc96af20b3d06f19c601a6a567ca241b34052`.
- PR #15 post-merge workflow evidence: `47065029004`.
- PR #16 merged historical baseline `f8099de25f3453380251e6ecfd1b8df712521c02`; its exact candidate workflow was `47072004648`.
- PR #17 merged migrations 59–60 as historical baseline `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`; exact candidate workflow `47091584638` passed, but no formal review was submitted.
- PR #18 merged migration 61 at `0d000ec125c097ae09a98ca414f443f57667a754`. Runs `47098618985` and `47099105835` passed; PR #18 nevertheless had no submitted review.
- PR #19 merged externally as `6e35e243f4daf0be7b0a05b70ab89d245a5a6e03` despite its incomplete warning and failed checks. Direct master commit `60104d920af52a4359da9424c76d26e19ca6eaad` followed; run `47126931939` failed Quality and Database/identity.
- PR #20 merged migrations 62–64 as baseline `a2a2ae56a73c5c64cd525eaa0c6bd7550dd37e57` without a submitted review despite its draft warning. Post-merge run `47140478144` passed all mandatory jobs; governance and Production validation remained unresolved.
- PR #21 merged migration 65 as baseline `34efb1d524fc95f8566df4118aba4279206d9072` without a submitted review despite its draft warning. Post-merge run `47164520179` passed all mandatory jobs; governance and Production validation remain unresolved.

These references preserve audit chronology; they do not convert missing independent review or owner-controlled acceptance into completion.

## Runtime and trust boundaries

| Layer | Principal paths | Dependency and enforcement boundary |
|---|---|---|
| Next.js App Router UI | `src/app/(app)/**`, `src/components/**` | Renders product workflows. Visibility is convenience only and never authorization. |
| Server actions and API routes | action files and 43 route/action modules under `src/app` | Validate untrusted form/body/query/ID input; require authenticated school/platform context before DAL/provider calls. |
| Better Auth | `src/lib/better-auth.ts`, `src/db/auth.ts`, `src/app/api/auth/[...all]/route.ts` | Sole application authentication authority for credentials, verification, recovery, sessions, MFA and rate limits. Uses dedicated auth database URL/login and `better_auth` schema. |
| Identity/context | `src/lib/context.ts`, `src/proxy.ts`, `src/lib/permissions.ts` | Maps Better Auth identity to `auth.users`, active memberships, selected school, canonical roles/permissions and platform administration. |
| Application database boundary | `src/db/index.ts`, `src/lib/db.ts` | Pooled PostgreSQL connection; restricted `authenticated` request role and transaction-local identity. Role/identity state must not leak through pool reuse. |
| DAL | 20 modules under `src/dal` | Parameterized queries and server-only domain reads/writes under trusted context. |
| PostgreSQL policy/domain layer | `db/migrations/*.sql` | Composite school keys, RLS, constraints, triggers, security-definer functions, audit, locks and idempotency. Migration/admin credentials are not runtime authorization. |
| Authentication and runtime readiness | `src/lib/auth-db-readiness.ts`, `src/lib/database-target.ts`, `scripts/auth-db-preflight.mts`, `scripts/runtime-db-preflight.mts` | Read-only target/schema/auth checks plus exact runtime NOINHERIT and role-membership checks; fail closed without revealing connection data. |
| Finance | `src/dal/finance.ts`, `src/dal/payments.ts`, `src/lib/payments/**`, payment routes | Provider evidence → strict runtime parsing → exact identity/amount/currency → domain-bound settlement token → atomic database state. School fees and platform subscriptions remain separate domains. |
| Messaging | `src/lib/mail*`, `src/lib/sms/**`, communication DAL/actions | SMTP configuration/delivery and Beem transactional/outbox submission. Configured, enabled, submitted and externally delivered are distinct states. |
| Private storage | `src/dal/files.ts`, `src/lib/storage/**`, file routes | School-owned metadata, constrained signed upload/download, tenant-prefixed keys, checksums, quota and durable cleanup. |
| Workers | `src/app/api/cron/**`, worker libraries, `vercel.json`, reconciliation workflow | Bearer authorization, bounded batches, leases, retries, idempotency and privileged role contracts. Schedule declaration does not prove execution. |
| Verification | `tests/**`, `scripts/**`, `.github/workflows/ci.yml` | Unit, migration, restricted PostgreSQL, auth, storage, RLS, security, production build and HTTPS Chromium gates. Provider doubles are not real-provider acceptance. |

## Owner provisioning boundary (migration 61)

`createSchoolAction` supplies a browser-generated idempotency UUID to `platform_provision_school_owner`. That platform-admin-only SECURITY DEFINER boundary serializes request/email/slug, performs minimum-data legacy UUID resolution internally, creates or reuses the unverified Better Auth identity, and calls the existing transactional school creator. Identity, school, membership, subscription, owner-contact, request-state, and audit writes therefore commit or roll back together. SMTP follows commit through durable `pending → sending → sent|failed|ambiguous` state; ambiguous transport outcomes cannot be blindly retried. See `docs/remediation/OWNER_PROVISIONING_DESIGN.md`.

## Identity and tenant flow

1. Better Auth validates the user and session against the dedicated `better_auth` schema.
2. Server context resolves the business identity and active membership from trusted server state.
3. Effective school identity is selected only from memberships; client IDs/cookies remain untrusted selectors.
4. Server actions/routes enforce explicit permission requirements.
5. `withUser` opens a transaction and sets request identity/role locally.
6. RLS, constraints and secure functions independently enforce membership, tenant relationships and business invariants.
7. Transaction completion or rollback clears local identity before pool reuse.

Required adversarial proof includes forged school/entity IDs, inactive/revoked membership, guardian/student links, cross-school CRUD/export/file/finance/API/action/worker access, and concurrent requests sharing the pool.

## Elevated PostgreSQL identities

| Identity | Intended scope | Prohibited scope |
|---|---|---|
| Migration/direct owner | forward migrations and explicit administration | deployed request authorization |
| `authenticated` | ordinary business requests under RLS | superuser/BYPASSRLS, auth secrets, unrestricted privileged functions |
| `better_auth_runtime` | direct CRUD needed by Better Auth in `better_auth` | school, student, finance and inherited elevated roles |
| `settlement_service` | narrow verified settlement/reconciliation functions | arbitrary administration or untrusted direct access |
| `maintenance_service` | narrow cleanup/maintenance functions | unrelated student/finance access |

Every role and SECURITY DEFINER function remains subject to Phase 4 catalog and behavior verification.

## Core product dependency chains

- **School onboarding:** authenticated user → onboarding action → restricted transaction → `register_school` → school/settings/default roles/owner membership/audit.
- **Staff onboarding:** join request → pending registration → authorized review → canonical membership/roles/audit.
- **Guardian portal:** invitation hash → authenticated claim → guardian/student/school link → parent-scoped RLS; revocation must remove visibility immediately.
- **Academics:** school year/term/class/stream/subject/teacher relationships → database constraints and migration 58 locking for current-state and timetable intervals.
- **School finance:** fee structure → immutable issued invoice → provider/manual payment → allocation/receipt → retained reversal/reconciliation evidence.
- **Platform billing:** platform invoice → separately authorized checkout/provider credentials → leased reconciliation → subscription update.
- **Files:** authorized reservation → constrained upload → metadata confirmation → authorized short-lived download → referenced-safe deletion/cleanup.
- **Notifications:** domain event/outbox → atomic claim → provider submission with attempt identity → bounded delivery/retry reporting.

## Configuration and operational dependencies

- `DATABASE_URL` is the pooled application target; `DATABASE_URL_UNPOOLED` is required for migrations; `AUTH_DATABASE_URL` is the dedicated Better Auth login to the intended same database.
- Target fingerprints improve endpoint/database comparison but do not replace Neon control-plane evidence.
- Node is repository-pinned to 22.x; actual Vercel runtime remains owner-evidenced.
- Health output must be sanitized and distinguish local validity from external provider operation.
- GitHub exact-head checks are necessary; enforced rulesets, independent review and bypass prevention remain owner governance evidence.

## Current confirmed gap entering Phase 1

The live Better Auth missing-table report conflicts with the repository's existing schema migrations. The code must prove target, schema, exact adapter contract, role and privileges separately. No duplicate schema or Production migration is justified by the error alone.

A separate confirmed Phase-7 gap is retained in the master register: health currently checks only two Beem variable names and does not accurately expose sender validation, secret fallback or dispatch enablement. It must not be fixed out of sequence before earlier issues complete.