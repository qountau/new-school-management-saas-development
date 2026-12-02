# ShuleDesk master issue register — 2026-12-02

Permanent statuses: `OPEN`, `IN PROGRESS`, `PASS`, `BLOCKED`, `FAIL`. A repository issue reaches PASS only with named passing evidence in the traceability matrix. External acceptance remains separately BLOCKED where applicable.

| Sequence | ID | Priority | Finding | Repository status | External status |
|---:|---|---|---|---|---|
| 1 | AUTH-001 | P0 | Better Auth exact-version schema mismatch | PASS | Production preflight BLOCKED |
| 2 | AUTH-002 | P1 | Reliable Neon app/auth target identity verification | PASS | Neon Console identity evidence BLOCKED |
| 3 | AUTH-003 | P1 | Better Auth role isolation, grants and readiness | PASS | Neon role setup BLOCKED |
| 4 | AUTH-004 | P1 | Registration, verification, recovery and activation errors | PASS | SMTP acceptance BLOCKED |
| 5 | AUTH-005 | P1 | Authentication lifecycle and MFA integration suite | PASS | Browser/SMTP acceptance BLOCKED |
| 6 | AUTH-006 | P1 | Persistent TOTP replay and step-up authorization | PASS | Browser authenticator acceptance BLOCKED |
| 7 | STO-001 | P1 | R2 dry-run read-only guarantee | PASS | Real R2 acceptance BLOCKED |
| 8 | STO-002 | P1 | Full reservation/upload/deletion/cleanup lifecycle | PASS | Real R2 acceptance BLOCKED |
| 9 | HEALTH-001 | P1 | Accurate sanitized dependency readiness | PASS | Production health BLOCKED |
| 10 | SEC-001 | P1 | Tenant isolation/RLS/authorization audit | PASS | Production policy state BLOCKED |
| 11 | FIN-001 | P1 | Payment evidence provenance/review integrity | IN PROGRESS | Production migration/data BLOCKED |
| 12 | FIN-002 | P1 | Settlement/reconciliation/idempotency integrity | OPEN | Provider sandbox/Production BLOCKED |
| 13 | OPS-001 | P1 | Environment/provider readiness | OPEN | Vercel/provider access BLOCKED |
| 14 | OPS-002 | P1 | Scheduled worker reliability | OPEN | Observed schedules BLOCKED |
| 15 | QA-001 | P1 | Missing auth/route/browser integration coverage | OPEN | Browser environment BLOCKED |
| 16 | QA-002 | P1 | Full existing-feature regression/acceptance | OPEN | Browser/providers BLOCKED |
| 17 | OPS-003 | P2 | Vercel access/runtime/deployment configuration | OPEN | Vercel access BLOCKED |
| 18 | OPS-004 | P2 | Branch protection and required CI governance | OPEN | GitHub permission BLOCKED |
| 19 | OPS-005 | P2 | TLS and Node.js consistency | OPEN | Neon/Vercel verification BLOCKED |
| 20 | DOC-001 | P2 | Stale/ambiguous operational documentation | OPEN | — |
| 21 | DOC-002 | P2 | Formal issue-to-test traceability and CI completeness | OPEN | — |

## Newly confirmed defects

| ID | Priority | Finding | Discovery |
|---|---|---|---|
| AUTH-007 | P1 | Database-name equality can produce a misleading auth target all-clear — resolved by endpoint/database fingerprint with explicit control-plane limitation | Baseline review; repository PASS, Neon Console evidence BLOCKED |
| STO-003 | P1 | Repeated/concurrent user deletion requests could issue duplicate R2 DELETE operations because pending/deleted rows remained claimable | STO-002 lifecycle test; repository PASS via migration `20261202000010`, real R2 BLOCKED |
| OPS-006 | P1 | Latest Vercel deployment failed; failure cause is unavailable without owner credentials | GitHub status for commit `73b1575` |

## Sequential execution rule

Only the current issue may be implemented. After focused tests, regression tests, review and matrix update, its repository status is closed as PASS/BLOCKED before the next issue begins. External portions remain BLOCKED without owner evidence even when repository status passes.
