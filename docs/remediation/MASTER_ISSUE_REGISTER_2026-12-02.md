> **Current audit status — 3 December 2026**
>
> Current audited `master` is PR #15 merge `1691ebd494fe693115baa0613a2df9d2c4757861` (tree `d41fc96af20b3d06f19c601a6a567ca241b34052`) with 58 migrations. PR #15 candidate `e6263f3c2924bebcc5182918c2f03cc66379b5d1` passed runs `47063561435` and `47064001648`; post-merge run `47065029004` passed all six jobs. PR #15 nevertheless merged without a formal review despite its NOT READY / DO NOT MERGE warning, extending the governance chronology. DOC-005 recurred after merge. Current work hardens AzamPay expiry/environment/schema/reference validation and expands payment/fee/guardian E2E acceptance without changing the 58 migrations. QA-002, GOV-001/GOV-002, independent review and owner-controlled Production/provider gates remain open. Decision: **NOT READY FOR PRODUCTION**.

# ShuleDesk master issue register — 2026-12-02

Allowed issue outcomes are `RESOLVED`, `BLOCKED — OWNER ACTION REQUIRED`, or `OPEN`. The table keeps repository and external evidence separate: repository work may be RESOLVED while the overall release issue remains blocked on an owner-controlled environment.

| Sequence | ID | Priority | Finding | Repository status | External status |
|---:|---|---|---|---|---|
| 1 | AUTH-001 | P0 | Better Auth exact-version schema mismatch | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Production migration/preflight and post-deploy health |
| 2 | AUTH-002 | P1 | Reliable Neon app/auth target identity verification | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Neon Console target and Vercel scope comparison |
| 3 | AUTH-003 | P1 | Better Auth role isolation, grants and readiness | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Neon role setup |
| 4 | AUTH-004 | P1 | Registration, verification, recovery and activation errors | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Preview/Production SMTP delivery and sender-domain evidence |
| 5 | AUTH-005 | P1 | Authentication lifecycle and MFA integration suite | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Browser/SMTP acceptance |
| 6 | AUTH-006 | P1 | Persistent TOTP replay and step-up authorization | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Browser authenticator acceptance |
| 7 | STO-001 | P1 | R2 dry-run read-only guarantee | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: non-Production private R2 dry-run evidence |
| 8 | STO-002 | P1 | Full reservation/upload/deletion/cleanup lifecycle | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: non-Production R2 CORS/checksum/lifecycle evidence |
| 9 | HEALTH-001 | P1 | Accurate sanitized dependency readiness | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Production health |
| 10 | SEC-001 | P1 | Tenant isolation/RLS/authorization audit | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Production role/policy fingerprint and negative acceptance |
| 11 | FIN-001 | P1 | Payment evidence provenance/review integrity | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Production migration/data |
| 12 | FIN-002 | P1 | Settlement/reconciliation/idempotency integrity | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Provider sandbox/Production |
| 13 | OPS-001 | P1 | Environment/provider readiness | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Vercel/project/team variable-name and scope inventory |
| 14 | OPS-002 | P1 | Scheduled worker reliability | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: GitHub secrets, approved dispatch, repeated run history and alerting |
| 15 | QA-001 | P1 | Missing auth/route/browser integration coverage | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: provider-backed Preview auth acceptance |
| 16 | QA-002 | P1 | Full existing-feature regression/acceptance | OPEN | BLOCKED — OWNER ACTION REQUIRED: Preview/Production provider acceptance |
| 17 | OPS-003 | P1 | Vercel access/runtime/deployment configuration | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: project scopes, alias, protection, logs and exact-commit runtime acceptance |
| 18 | OPS-004 | P2 | Branch protection and required CI governance | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: ruleset, required check and review evidence |
| 19 | OPS-005 | P2 | TLS and Node.js consistency | RESOLVED | BLOCKED — OWNER ACTION REQUIRED: Neon verify-full and Vercel Node evidence |
| 20 | DOC-001 | P2 | Stale/ambiguous operational documentation | RESOLVED | RESOLVED |
| 21 | DOC-002 | P2 | Formal issue-to-test traceability and CI completeness | RESOLVED | RESOLVED |
| 22 | ONB-001 | P1 | School self-registration authorization policy and action defense | RESOLVED | RESOLVED |
| 23 | JOIN-001 | P1 | Separate canonical staff onboarding from guardian claims | RESOLVED | RESOLVED |
| 24 | STAFF-001 | P1 | Legacy staff-registration membership schema references | RESOLVED | RESOLVED |
| 25 | AUTH-CLAIM-001 | P1 | Guardian claim redirect and safe error handling | RESOLVED | RESOLVED |
| 26 | PERM-001 | P2 | Authoritative permission and role catalogue | RESOLVED | RESOLVED |
| 27 | DEBUG-001 | P2 | Production debug context exposure | RESOLVED | RESOLVED |
| 28 | DEBUG-002 | P2 | Staff-request application-layer authorization | RESOLVED | RESOLVED |
| 29 | NAV-001 | P1 | Staff Requests navigation used obsolete `users.manage` | RESOLVED | RESOLVED |
| 30 | STAFF-UI-001 | P1 | Rejection reason UI/action disagreed with SQL 3–300 contract | OPEN | RESOLVED |
| 31 | SUB-UI-001 | P1 | Unauthorized members saw platform checkout controls | RESOLVED | RESOLVED |
| 32 | DOC-003 | P1 | Post-PR #7 engineering reports and evidence were stale | RESOLVED | RESOLVED |
| 33 | CI-001 | P0 | Production browser acceptance used an HTTP origin incompatible with enforced production HTTPS and Secure cookies | RESOLVED | RESOLVED in disposable CI; Production unchanged |
| 34 | STAFF-E2E-001 | P0 | Pre-hydration Approve click could be lost before the client `onClick` listener attached | RESOLVED | RESOLVED in production-built hosted browser evidence pending exact final run |
| 35 | DOC-004 | P1 | Reports predated the PR #8/#9 merge failures and current remediation | RESOLVED | RESOLVED at remediation snapshot; final run links must be appended after execution |
| 36 | GOV-001 | P1 | PR #8 and PR #9 merged without the required successful exact-head/review evidence | OPEN | BLOCKED — OWNER ACTION REQUIRED: branch protection and independent-review evidence |
| 37 | GOV-002 | P0 | PR #11 merged after failed Required checks and without recorded independent review | OPEN | BLOCKED — OWNER ACTION REQUIRED: verified enforced ruleset/protection, bypass inventory and merge-negative evidence |
| 38 | SUP-001 | P1 | Support reply INSERT supplied fewer values than target columns | RESOLVED | Application fix passed PR #12 exact-head runs; SUP-002 tracks separate RLS hardening |
| 39 | E2E-PAY-001 | P1 | Stale-payment browser assertion queried `payments.gateway_reference` instead of canonical gateway state | RESOLVED | Corrected canonical assertion passed PR #12 exact-head runs |
| 40 | E2E-FILE-001 | P2 | File upload browser locator ambiguously matched two controls | RESOLVED | Stable `#up-file` selector passed PR #12 exact-head runs; E2E-FILE-002 tracks the later action race |
| 41 | E2E-FILE-002 | P1 | File deletion test reloaded before the server-action response completed | RESOLVED | Deterministic completion passed two exact-head hosted runs |
| 42 | SUP-002 | P1 | Support-reply insert policy did not bind author identity or platform provenance | RESOLVED | Forward migration and restricted-role tests passed two exact-head hosted runs |
| 43 | DOC-005 | P1 | Active baseline drift recurred after PR #13, PR #14 and PR #15 merged | RESOLVED | Post-PR15 baseline reconciled with a new authoritative report; history retained; exact-head CI remains a candidate gate |
| 44 | TT-001 | P1 | Timetable resource conflicts compared period IDs instead of overlapping clock intervals | RESOLVED | Forward-only migration 58 uses half-open intervals and school/year/day transaction locks; passed hosted run `47063130317` |
| 45 | TERM-001 | P1 | Current term/year and parent date invariants were not serialized against concurrent writes | RESOLVED | Migration 58 parent/child row locking plus deterministic two-connection test; passed hosted run `47063130317` |
| 46 | DB-TEST-001 | P1 | Migration 57 had static source assertions but no focused PostgreSQL behavior/concurrency suite | RESOLVED | `tests/db/academic-workflows.test.mjs` added; hosted database evidence passed in `47063130317` |
| 47 | PAY-002 | P1 | AzamPay token expiry defaulted to an assumed 55-minute lifetime when missing | RESOLVED | Provider expiry is required, parseable and usable; focused HTTP-contract tests added |
| 48 | PAY-003 | P1 | Platform AzamPay environment silently defaulted to sandbox | RESOLVED | Explicit `sandbox` or `production` is required together with complete platform credentials |
| 49 | PAY-004 | P1 | Provider checkout/status bodies were cast without runtime schema validation and status IDs were not bound to the requested transaction | RESOLVED | Runtime schemas reject missing/ambiguous responses and status identifiers require an exact match |

## Current-prompt ID crosswalk

Permanent IDs are not repurposed. The current prompt's “AUTH-003 email verification and recovery delivery” maps to existing permanent issue `AUTH-004`; its `AUTH-002 / OPS-001` target/environment work maps to existing `AUTH-002` plus `OPS-001`. The current prompt's payment environment finding will receive a new permanent `PAY-001` row when that sequential issue starts.

## Newly confirmed defects

| ID | Priority | Finding | Discovery |
|---|---|---|---|
| AUTH-007 | P1 | Database-name equality can produce a misleading auth target all-clear — resolved by endpoint/database fingerprint with explicit control-plane limitation | Baseline review; repository RESOLVED, Neon Console evidence BLOCKED |
| STO-003 | P1 | Repeated/concurrent user deletion requests could issue duplicate R2 DELETE operations because pending/deleted rows remained claimable | STO-002 lifecycle test; repository RESOLVED via migration `20261202000010`, real R2 BLOCKED |
| PAY-001 | P1 | School AzamPay environment could silently fall back to sandbox when canonical `AZAMPAY_ENVIRONMENT` was missing/misspelled | Repository RESOLVED at `bd28343`; BLOCKED — OWNER ACTION REQUIRED: authorized sandbox transaction and Vercel name/scope evidence |
| OPS-006 | P1 | Historical Vercel failure is superseded by a successful deployment status on `6520340`, but runtime health/alias/protection remain unverified | Refreshed baseline; deployment status RESOLVED, runtime acceptance BLOCKED — OWNER ACTION REQUIRED |

## Sequential execution rule

Only the current issue may be implemented. After focused tests, regression tests, independent review and matrix update, its repository status becomes RESOLVED or remains OPEN before the next issue begins. Any owner-controlled acceptance remains `BLOCKED — OWNER ACTION REQUIRED` without direct evidence.
