# ShuleDesk engineering remediation report

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

**Date:** 2026-12-02  
**Branch:** `arena/3d0426f8-new-school-management-saas-dev`  
**Base:** `5ddef9bf9abefb0f29ef463c22f1bc081991191b`  
**Decision:** **NOT FULLY VERIFIED — EXTERNAL EVIDENCE REQUIRED**

This decision is intentionally not “production ready.” Available code, PostgreSQL, unit, storage-emulator, static-security and build checks pass. Supabase Preview, AzamPay sandbox, Beem, real R2 cleanup, scheduled-host execution, credential rotation and backup restore require owner-controlled systems and remain unverified.

## 1. Engineering remediation summary

| Severity | Root cause | Correction | Evidence |
|---|---|---|---|
| P0 | Two migrations had version `20261130000012`; their seven-argument `issue_settlement_token` definitions used different parameter order/names, causing PostgreSQL to reject `CREATE OR REPLACE`. | Removed the duplicate settlement migration, retained one unique `000012`, dropped historical overloads before creating the canonical `(school, order, amount, currency, transid, reference, domain)` function, and repeated forward convergence in `000015/000016`. | Fresh 43-migration install; automated 38-base + 5-upgrade verification; idempotent rerun; canonical ACL checks. |
| P0 | `platform_checkout_orders.next_check_at` was referenced but never guaranteed to exist. | Added it idempotently in `000014` and forward convergence in `000016`; checkout creation seeds reconciliation timing. | Fresh migration and platform DB tests. |
| P0 | Final migrations could preserve `verified_currency text`, NULL rows, and inconsistent contracts. | Ephemeral verification tokens are invalidated during deployment; column converges to `char(3) NOT NULL`; financial history tables are untouched. | Fresh and upgrade migration checks. |
| P0 | `resolve_unmatched_payment` referenced nonexistent `payments.invoice_id`. | Validate ownership via `payment_allocations`, then exact amount/currency/allocation and replay checks. Updated realistic fixture. | 8 unmatched-payment DB tests; complete DB suite. |
| P0 | Checkout/API code directly wrote tables whose authenticated writes were revoked. | Added narrow security-definer transitions for school/platform checkout outcomes, provider verification status and event logging; service-role ACLs replace owner bypass. | Static RLS audit reports no owner-dependent table operations; DB tests pass. |
| P0 | School members with settings permission could record their own manual SaaS payment and extend service. | Manual/bank platform settlement is platform-admin-only; mobile money remains provider-token-only; renewal uses `period_end + 1` and paid billing cycle. | Platform settlement/security DB suites. |
| P0 | Production authentication was a local scrypt cookie adapter. | Added Supabase SSR provider, verified `getUser`, PKCE callback, cookie refresh proxy, sign-up/email confirmation path, recovery/update flow, global sign-out after password change, admin owner provisioning; Production refuses local mode. | Typecheck/build passed. Live Supabase is not externally verified. |
| P1 | App role was syntactically checked but not proven non-superuser/non-BYPASSRLS/assumable at runtime. | Runtime role validation plus transaction-local role and JWT settings; no pooled identity leakage. | Expanded RLS gate and 157 DB tests. |
| P1 | RLS audit covered six tables and static audit could report without failing. | Discover all tenant tables, cover required financial/storage/platform domains, verify role ACL/policies/functions, inventory dynamic SQL/role switches, remove report-only mode, fail CI. | `check:rls` and `audit:rls` pass against PostgreSQL 16. |
| P1 | R2 cleanup exposed POST only, queried `files.path`, lacked run locking/audit and safe validation. | GET + retained POST, `uploaded_files.storage_path`, paginated listing, 24–720 h retention, recent/reference/path protection, advisory lock, dry run, redacted errors, run audit table. | 3 cleanup unit tests and 8 storage integration tests; real R2 remains unverified. |
| P1 | Daily Vercel Hobby reconciliation contradicted “every 2 minutes.” | Kept daily Vercel invocation only as fallback; added authenticated, concurrency-limited GitHub Actions five-minute scheduler and corrected runbook. | Workflow/code inspection; actual scheduled run requires owner secrets. |
| P1 | `parseFloat`/`Math.round` converted payment amounts. | Exact BigInt minor-unit parser and safe whole-unit gateway conversion; fractional, non-positive and unsafe values fail closed. | Money unit tests; unit and DB suites. |
| P1 | Reserved AzamPay callback persisted/logged unverified payloads. | Authenticated callback is ignored with 202; no payload persistence or sensitive body logging; polling remains authoritative. | Typecheck/unit tests; no sandbox claim. |
| P1 | Dependency audit had critical/high/moderate development-tree findings. | Removed unused Drizzle schema-push tooling, removed vulnerable `s3rver`, replaced it with a minimal in-repo test server, and overrode vulnerable `cross-spawn`; lockfile regenerated. | `npm audit --audit-level=moderate`: 0 vulnerabilities. |
| P1 | CI omitted RLS static gate, history scanning, dependency audit and upgrade proof. | Fail-closed ordered workflow, PostgreSQL 16, full-history checkout/Gitleaks, audit, build, immutable action SHAs, minimal permissions and upgrade test. | Local equivalent stages pass; hosted CI/Gitleaks run not yet observed. |

## 2. Technical change report and exact files

### Created

- `.github/workflows/reconcile-payments.yml` — authenticated five-minute alternative scheduler.
- `scripts/verify-migration-upgrade.mjs` — disposable previous-state upgrade and rerun proof.
- `src/app/auth/callback/route.ts` — Supabase PKCE callback with safe redirect allowlist.
- `src/app/(auth)/reset/update/page.tsx` — recovery-session password update form.
- `src/proxy.ts` — Supabase SSR session validation/refresh.
- `src/lib/storage/cleanup-core.ts` — bounded retention and orphan classification.
- `db/migrations/20261201000001_operational_trust_boundaries.sql` — forward convergence, service roles/functions, auth throttle and cleanup audit.
- `tests/storage/s3-test-server.mjs` — dependency-free storage integration fixture.
- `tests/unit/migrations.test.mjs` — duplicate-version/name validation.
- `tests/unit/money.test.mjs` — exact gateway conversion.
- `tests/unit/storage-cleanup.test.mjs` — grace/reference/recent/path/pagination safety.
- `docs/remediation/ARCHITECTURE_AND_DEPENDENCY_MAP.md` — verified dependency map.
- `docs/remediation/ENGINEERING_REMEDIATION_REPORT_2026-12-02.md` — this report.

### Modified

- `.env.example` — Supabase and local-only auth contract; no values.
- `.github/workflows/ci.yml` — complete ordered release gate.
- `README.md`, `docs/01-analysis-and-architecture.md`, `docs/02-handover-and-merge.md`, `docs/MIGRATION/SUPABASE_AUTH_MIGRATION.md` — corrected authentication status.
- `docs/operations/payment-reconciliation.md` — actual Hobby/five-minute scheduling and runbook.
- `package.json`, `package-lock.json` — scripts, Supabase dependencies, vulnerable/unused dependency removal and override.
- `scripts/lib/migrate.mjs` — deterministic names/versions, atomic history, advisory lock.
- `scripts/check-rls.mjs` — comprehensive role/RLS/ACL/function gate.
- `scripts/audit-rls-writes.mjs` — fail-closed SQL inventory and authorization audit.
- `src/db/index.ts` — plain `pg` pool; removed unused Drizzle runtime wrapper.
- `src/lib/db.ts` — fail-closed app-role capability validation and local request context.
- `src/lib/auth.ts` — real production Supabase adapter plus isolated local adapter.
- `src/lib/fees/money.ts` — exact safe gateway conversion.
- `src/lib/cron/platform-admin.ts` — maintenance-role automation identity boundary.
- `src/lib/payments/webhook.ts`, `src/lib/payments/platform-settlement.ts` — no direct order/event writes; role-separated settlement.
- `src/app/(app)/finance/payments/online/actions.ts` — exact amount conversion and explicit rejection handling.
- `src/app/(auth)/actions.ts` — Supabase-aware public registration.
- `src/app/platform/actions.ts` — provider-issued setup links.
- `src/app/api/payments/platform/checkout/route.ts` — exact amount and narrow DB transitions.
- `src/app/api/payments/azampay/webhook/route.ts` — ignore unsupported unverified callbacks safely.
- `src/app/api/cron/r2-cleanup/route.ts` — GET, correct metadata, pagination, retention, locking, audit and safe responses.
- `db/migrations/20261130000012_audit_p0_p1_fixes.sql` — canonical token contract and portable role grant.
- `db/migrations/20261130000014_platform_billing_cycle_and_reconciliation.sql` — guaranteed `next_check_at`.
- `db/migrations/20261130000015_consolidated_settlement_and_late_payment.sql` — type convergence, settlement/renewal/checkout/manual-payment/unmatched fixes.
- `tests/db/unmatched-payments.test.mjs` — schema-correct allocated-payment fixtures and assertions.
- `tests/storage/files-storage.test.mjs` — secure in-repo S3 fixture.

### Removed

- `db/migrations/20261130000012_settlement_contract_and_late_payment_policy.sql` — duplicate version and conflicting function contract; all final behavior is in unique `000012`, consolidated `000015`, and forward `000016`.
- `drizzle.config.ts` — unused competing schema-push path; SQL migrations are the sole schema source.

No production data, credentials, infrastructure or Git history was modified.

## 3. Test execution report

Environment: Node 22.22.3, npm 10.9.8, disposable PostgreSQL 16.16 at localhost, no Production records or real payment traffic.

| Command | Result | Counts / notes |
|---|---|---|
| `npm run typecheck` | PASS | 0 TypeScript errors |
| `npm run lint` | PASS with one pre-existing warning | 0 errors; one Next.js internal-navigation warning |
| `npm test` | PASS | 135 tests, 30 suites, 0 failed/skipped |
| `DATABASE_URL=… npm run migrate` on empty DB | PASS | 43 migrations |
| `DATABASE_URL=… npm run test:migrations` | PASS | 38 prior-state migrations + 5 upgrades; canonical contract; rerun applied 0 |
| Independent migration scenario harness | PASS | 11/11 scenarios, including original error reproduction, stale signature and ACL convergence |
| `DATABASE_URL=… DB_APP_ROLE=authenticated npm run test:db` | PASS | 157 tests, 42 suites, 0 failed/skipped |
| `… npm run test:storage` | PASS | 8 tests, local S3-compatible fixture |
| `… npm run check:rls` | PASS | restricted role, zero-identity visibility, policy/privileged-function checks |
| `… npm run audit:rls` | PASS | 218 source files, 409 SQL operations; 24 dynamic paths and 13 role switches inventoried |
| `npm audit --audit-level=moderate` | PASS | 0 vulnerabilities |
| Production-mode `npm run build` with non-secret CI placeholders | PASS | Next.js build, including Proxy and new auth/reset routes |

Not executed: hosted GitHub CI, Gitleaks action, Playwright browser suite, authorized Preview, Supabase live auth, AzamPay sandbox, Beem, Cloudflare R2 sandbox, Production, or backup restore.

## 4. Security verification report

### Verified locally/database-tested

- Application role exists, is assumable, and is neither superuser nor BYPASSRLS.
- Request identity and role are transaction-local; pool state is reset by transaction completion.
- All discovered `school_id` tables have RLS enabled.
- No-membership identity has zero visibility where SELECT is granted.
- Required privileged settlement/reconciliation functions are not executable by `authenticated`.
- Cross-school reads/writes, platform-admin student-finance boundary, guardian isolation, file access and financial immutability pass DB tests.
- Static audit no longer exits successfully on owner-dependent access.
- Payment/webhook errors return generic output and avoid sensitive payload logging.
- Dependency audit is clean.

### Implemented but externally unverified

- Supabase SSR login/sign-up/email confirmation/recovery/session refresh/admin provisioning.
- Full-history Gitleaks CI step (configured, not observed on GitHub).
- R2 live bucket behavior and cleanup audit.
- GitHub scheduled reconciliation.

### Blocked / owner action

- Rotate every credential ever present in `.env.local` history. No rotation was attempted.
- Configure Supabase URL/keys, redirect allowlist, email delivery, password policy and platform-admin MFA/strong re-authentication policy.
- Run authorized Preview attack tests and browser journeys.
- Verify backup retention and perform a real isolated restore.

## 5. Financial integrity report

Database-tested behavior includes exact NUMERIC arithmetic, fee/discount/scholarship parity, invoice snapshots, billing periods, installment behavior, idempotent payment/receipt creation, allocation/overpayment protection, immutable confirmed records, authorized reversals, late fees, platform invoice/payment/receipt/renewal, duplicate settlement defense and domain separation.

Corrections in this remediation additionally ensure:

- gateway amounts are never rounded with JavaScript floating point;
- provider amount, currency and identifier are mandatory for automatic settlement;
- settlement token order is identical across SQL/TypeScript/tests;
- closed orders cannot become paid automatically;
- unmatched school payments use allocation ownership, not a nonexistent invoice column;
- platform manual payment requires platform admin;
- subscription starts its next period on `period_end + 1` and preserves billing cycle;
- school-fee and platform settlement functions/tables/credentials remain independent.

AzamPay responses are HTTP-mocked/unit-tested only. No real financial transaction was performed.

## 6. AzamPay report

Implemented and tested contracts cover token caching/coalescing, MNO provider validation, whole TZS amounts, server-side status polling, exact status/amount/currency/identifier validation, no POST retry, bounded GET retry, duplicate/idempotent settlement and late-payment review.

The official documentation host was not reachable from this authorized workspace allowlist, and no sandbox credentials were available. Therefore the existing endpoint/field documentation was **not re-certified against live official docs**, and no checkout/status/failure evidence is labeled sandbox-tested. This is a release blocker, not a simulated pass.

Required owner evidence: successful and failed checkout, status verification with explicit currency, invalid credentials/JSON/timeouts, duplicate notification, mismatch handling and late-payment reconciliation—sanitized without keys, tokens, phone numbers or full payloads.

## 7. Cron and hosting report

`vercel.json` provides daily Hobby-compatible jobs: SMS 00:00, platform sync 01:00 fallback, invoices 02:00, reminders 02:30, renewals 03:00, late fees 03:30 and R2 cleanup 04:00 UTC.

Platform reconciliation requires more than daily execution. `.github/workflows/reconcile-payments.yml` calls the authenticated worker every five minutes. Owner must set `RECONCILIATION_APP_URL` and `CRON_SECRET`, enable scheduled Actions and monitor execution before enabling payments.

R2 cleanup is now compatible with Vercel GET, retains POST for operators, enforces a 24-hour minimum, handles every ListObjectsV2 page, protects referenced/recent/out-of-namespace objects, supports dry run, prevents overlap and records sanitized run counts. Real R2 deletion is not authorized or verified.

## 8. Release-readiness matrix

| Area | Evidence | Environment | Result | Remaining risk / owner action |
|---|---|---|---|---|
| TypeScript | `tsc --noEmit` | Local/CI-equivalent | PASS | Observe hosted CI |
| Lint | ESLint | Local | PASS (warning) | Optional navigation warning cleanup |
| Unit tests | 135 tests | Local | PASS | None known |
| Migrations | Fresh + 38→43 + rerun | PostgreSQL 16 | PASS | Apply only after backup/change review |
| Database tests | 157 tests | PostgreSQL 16 | PASS | Hosted DB parity |
| Storage tests | 8 tests | Local S3 fixture | PASS | R2 sandbox required |
| RLS | Restricted-role scripts + DB attacks | PostgreSQL 16 | PASS | Hosted-role check |
| Tenant isolation | Cross-school/guardian tests | PostgreSQL 16 | PASS | Preview HTTP/browser attacks |
| Financial lifecycle | DB suites | PostgreSQL 16 | PASS | Provider sandbox |
| AzamPay | HTTP mocks + DB settlement | Local | BLOCKED | Official-doc and sandbox evidence |
| Platform billing | DB settlement/reconciliation | PostgreSQL 16 | PASS | Sandbox and scheduler evidence |
| Authentication | Code/build | Local | NOT VERIFIED | Configure/test live Supabase; MFA decision |
| Cron | Workflow/config | Repository | NOT VERIFIED | Configure secrets and observe runs |
| Secrets | CI Gitleaks configured | Not run on GitHub | BLOCKED | Full-history result + credential rotation |
| Dependencies | npm audit | Local | PASS (0) | Continue automated gate |
| Browser | Build only | No Preview | NOT VERIFIED | Playwright/Preview journeys |
| Backups | No provider access | N/A | BLOCKED | Prove isolated restore |
| Production | Not deployed/tested | Production | NOT VERIFIED | Owner approval after all blockers |

## 9. Owner handover checklist

- [ ] Review and merge only after hosted CI (including Gitleaks) passes.
- [ ] Rotate database, auth, AzamPay, Beem, R2, webhook, cron and any other historically exposed credentials; record dates/owners without values.
- [ ] Configure Supabase Auth variables, redirect URLs, SMTP/email templates, password/session policy, email verification and platform-admin MFA/strong re-authentication.
- [ ] Migrate/validate existing identities in an authorized staging project.
- [ ] Obtain AzamPay sandbox access and complete sanitized success/failure/mismatch/replay/late-payment evidence.
- [ ] Configure separate platform and school merchant credentials.
- [ ] Configure Beem credentials/sender and verify accepted vs delivered states.
- [ ] Configure a disposable R2 bucket, run cleanup dry-run, inspect candidates, then authorize deletion testing.
- [ ] Add GitHub `RECONCILIATION_APP_URL` and `CRON_SECRET`; observe five-minute runs and alerting.
- [ ] Verify all Vercel cron environment values and Hobby limitations; do not treat daily platform sync as sufficient.
- [ ] Prove database backup restore in an isolated environment.
- [ ] Deploy Preview only after CI; run desktop/tablet/mobile Playwright journeys and cross-tenant attacks with disposable data.
- [ ] Enforce branch protection, required checks, owner approvals and no automatic Production deployment.

## Final decision

**NOT FULLY VERIFIED — EXTERNAL EVIDENCE REQUIRED.**

Code-level and available isolated-environment checks pass. Production authorization is not granted. External provider, secret-rotation, Preview, scheduler and recovery evidence remain mandatory.
