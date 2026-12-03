# ShuleDesk Remediation Progress

**Updated:** 2026-12-03
**Branch:** `arena/3d0426f8-new-school-management-saas-dev`
**Current verified implementation revision:** `df43bc1108b492dbce1c4497cc6f82a48ce35213` (workflow `47162540085`)
**Current master baseline:** `a2a2ae56a73c5c64cd525eaa0c6bd7550dd37e57` (64 immutable migrations; passed workflow `47140478144`)
**Current branch inventory:** 65 migrations; migrations 1–64 immutable; migration 65 forward-only
**Current phase:** Post-PR #20 deep-audit remediation
**Current issue:** DB-001 / SMS-002 / WORK-001 / AUTHZ-001 / DOC-001
**Current status:** `VERIFIED COMPLETE`
**Release decision:** `REMEDIATION INCOMPLETE — ISSUES REMAIN`

## Current baseline reconciliation

- Verified and fast-forwarded the assigned branch to `origin/master` at `a2a2ae56a73c5c64cd525eaa0c6bd7550dd37e57`; baseline has exactly 64 immutable migrations.
- PR #20 was externally merged without a submitted review. Its post-merge workflow `47140478144` passed Quality, Database/identity, browser, security/policy, build, and Required checks; this does not establish Production readiness.
- Current implementation adds read-only runtime-role membership preflight, post-reminder SMS scheduling, separated provider/report persistence errors, conservative Beem acceptance classification, safe cron logging, behavioral student authorization tests, and migration 65.
- Exact-head workflow `47162540085` passed all mandatory gates: 242 unit tests, fresh/upgrade migrations, read-only runtime preflight, restricted RPC contract, full database/auth/storage suites, RLS/security, dependency audit, production build, browser acceptance, and Required checks.

## Historical PR #19 baseline reconciliation

- Verified and fast-forwarded the assigned branch to historical `origin/master` at `60104d920af52a4359da9424c76d26e19ca6eaad`; that baseline had exactly 61 migrations.
- Preserved PR #18 history and PR #19 merge `6e35e243f4daf0be7b0a05b70ab89d245a5a6e03`. PR #19 was merged externally despite its incomplete warning and failed checks.
- Preserved failed baseline workflow `47126931939`: build, security and browser passed; Quality and Database/identity failed; Required checks failed.
- Migration 62 is the first forward-only change after the immutable baseline and defines explicit maintenance, SMS and settlement execution contracts.

## Completed

### Phase 0 — architecture discovery and baseline protection

- Fetched and verified `origin/master` at `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`.
- Confirmed the user's stated SHA is the current remote master, not merely a historical reference.
- Confirmed the local working branch was clean, then fast-forwarded it to the merge commit without switching branches or writing to master.
- Enumerated repository branches, 58 migrations, 43 API/action files, DAL modules, tests, scripts, workflows and active remediation documents.
- Confirmed PR #16 was merged by another actor with no submitted review; exact candidate run `47072004648` passed, but this does not satisfy independent review or Production acceptance.
- Queried GitHub governance: rulesets returned `[]`; branch-protection lookup returned HTTP 403. No enforcement claim is made.
- Reviewed the runtime/auth/database, tenant context, finance, messaging, storage, worker and CI dependency boundaries using source and existing documentation.
- Established the permanent master register, progress memory, feature preservation register, engineering decisions and final-report scaffold.
- Reconciled `ARCHITECTURE_AND_DEPENDENCY_MAP.md` to the current baseline.

## AUTH-001 completion

Exact head `ed52438eab2e983749a0588b24d8fcb6125fc7bd` passed workflow `47085484737`: Quality, Database and identity, Production browser acceptance, Security and repository policy, Production build and Required checks. The disposable database job performed fresh migration, approved-target fingerprint generation, isolated-login preflight, upgrade checks and Better Auth schema/lifecycle/role-denial tests. AUTH-001 is `VERIFIED COMPLETE` at the code level. The Production target/migration/credential operation remains separately blocked on owner access.

## AUTH-002 completion

Migration 59 and the dynamic installed-adapter unique/index/FK contract passed exact-head run `47086304289`, including fresh and upgrade migration paths, Better Auth lifecycle/schema tests, all database/auth/storage regressions, security/RLS, build and 24 Chromium cases. AUTH-002 is `VERIFIED COMPLETE`.

## AUTH-003 completion

The initial catalog runs exposed a sequence-query defect and then the real gap: `better_auth_runtime` inherited PUBLIC execution on 19 unrelated public SECURITY DEFINER routines. Migration 60 removes that path while preserving explicit intended-role grants and non-definer pgcrypto execution. Exact head `da78e50` passed workflow `47091022176`, including fresh/upgrade migrations, the strict catalog allowlist, all database/auth/storage tests, security/RLS, build and 24 Chromium cases. AUTH-003 is `VERIFIED COMPLETE`.

## Baseline reconciliation after PR #17

- Verified `origin/master` at `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`, with 60 migrations and exact candidate run `47091584638` green.
- Preserved historical PR #16 baseline `f8099de25f3453380251e6ecfd1b8df712521c02` and its 58-migration state.
- Confirmed PR #17 was merged by another actor without a submitted review despite its DO NOT MERGE status; rulesets remain `[]` and protection inspection remains HTTP 403.
- Fast-forwarded only the assigned remediation branch; master remains read-only.

## OWNER-001 / OWNER-002 — VERIFIED COMPLETE

Migration 61 replaces the forbidden Better Auth-pool lookup with a no-direct-grant minimum-data platform boundary and makes owner identity, school, membership, subscription, owner contact, request state, and audit one atomic transaction. It supports new, legacy, and existing verified identities without hash copying or automatic verification. Browser-generated request IDs, advisory locks, immutable payload hashes, and canonical uniqueness make retries/concurrency converge. Activation follows commit with durable claims, explicit ambiguous outcomes, and evidence-based audited reconciliation.

Exact implementation head `04e0615` passed workflow `47098618985`: fresh and historical upgrade migrations; real eight-connection duplicate provisioning; all database, Better Auth, storage and restricted-role suites; Quality; Security; production build; 24 Chromium cases; Vercel; and Required checks.

## AUTH-004A code boundary complete; Production state external

Head `e3fec63` passed workflow `47105086207`, including fresh/upgrade migrations, the dedicated auth login, migration-ledger preflight, schema/index/privilege checks, all database/auth/storage suites, static RLS/security, build and browser acceptance. Diagnostics now separate endpoint fingerprint, database name, migration ledger/state, schema existence/access, tables, columns, indexes, direct login/role attributes and table privileges without returning connection data. The owner procedure requires a read-only direct migration-ledger probe and never applies migrations. Actual Production Neon branch, migration state, credentials and post-deploy health remain `BLOCKED — EXTERNAL ACCESS REQUIRED`.

The same run re-executed OWNER-001/OWNER-002 new/legacy/existing identity, rollback, restricted-role, parallel convergence, activation claim/ambiguity and audited recovery coverage on the 61-migration baseline.

## AUTH-004 — VERIFIED COMPLETE

Workflow `47105785377` at head `e5163a6` passed all mandatory jobs. The HTTP lifecycle now proves mailed verification-token completion rather than directly mutating verification state, unverified sign-in denial, expired and single-use reset-token rejection, old-password invalidation, revocation of pre-reset sessions, MFA/TOTP/recovery-code regression, and protected MFA disable. Existing registration orchestration tests retain duplicate non-enumeration and explicit delivery/configuration failure states. Real SMTP acceptance remains an owner-controlled MAIL-001/MAIL-002 gate and is not inferred from the controlled test server.

## DB-001 / DB-002 / DB-003 — VERIFIED COMPLETE

Root cause is confirmed: global PUBLIC execution removal was correct, but worker entry points lacked explicit role grants; three workers also substituted an unprovisioned all-zero UUID. Migration 62 adds narrow maintenance, settlement and dedicated SMS role grants. Cron routes now use explicit worker-role transactions, SMS provider calls occur outside database transactions, the duplicate reconciliation route is removed, and non-superuser tests invoke each RPC plus cross-role/table denials. Run `47130604698` proved the restricted contract and migration upgrade pass, then exposed duplicate execution of the contract without its restricted URL; the URL is now retained across the database suite. Run `47131276778` passed database tests but was canceled after the plaintext SMTP fixture hung under mandatory STARTTLS. The fixture now performs a real TLS upgrade and includes a no-STARTTLS rejection test. Exact-head run `47134256727` passed Quality, fresh/upgrade migration verification, restricted-role RPC and denial checks, all database/auth/storage suites, security/RLS, build, 24 Chromium tests and Required checks. DB-001–003 are code-level `VERIFIED COMPLETE`; MAIL-001 and SMS reliability remain open for their broader acceptance criteria.

## Files changed in this program

- `docs/remediation/MASTER_REMEDIATION_REGISTER.md`
- `docs/remediation/REMEDIATION_PROGRESS.md`
- `docs/remediation/FEATURE_PRESERVATION_REGISTER.md`
- `docs/remediation/ENGINEERING_DECISIONS.md`
- `docs/remediation/FINAL_ENGINEERING_VERIFICATION_REPORT.md`
- `docs/remediation/ARCHITECTURE_AND_DEPENDENCY_MAP.md`

## Migrations

- Baseline migrations 1–61 are immutable and remain unmodified.
- Migration 59 aligns Better Auth indexes; migration 60 removes implicit PUBLIC SECURITY DEFINER execution; migration 61 implements atomic owner provisioning.
- New migration 62 establishes explicit maintenance, SMS and settlement worker execution allowlists.

## Tests executed in this program

- `npm run typecheck`: passed.
- `npm run lint`: passed.
- Initial `npm test`: 217 passed, 1 failed. The traceability test correctly detected that the rewritten architecture map had omitted historical PR #7/PR #15 SHA, tree and run references.
- Corrected rerun `npm test`: 218 passed, 0 failed, 0 skipped.
- `git diff --check`: passed.

- AUTH-002 implementation local rerun: typecheck, lint, all 218 unit tests, and `git diff --check` passed.

Prior run `47072004648` remains historical baseline evidence, not evidence for future edits.

## Remaining work

AUTH-001 through DOC-001 remain governed by the master register. GOV-001 is blocked on owner-level repository settings and independent-review evidence. Production database, provider, Vercel and delivery operations remain prohibited and owner-controlled.

## Exact next action

For AUTH-004, inspect the complete registration/verification/recovery/reset/activation chain and test matrix, reproduce any uncovered failure first, then implement and verify code-level delivery semantics without using a live mailbox.