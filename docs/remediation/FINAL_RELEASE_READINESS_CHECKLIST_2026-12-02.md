# Final remediation checklist

Status vocabulary: **confirmed**, **already fixed and verified**, **fixed by this task**, **blocked by external access/approval**.

| Priority | Finding | Status | Repository evidence / required external evidence |
|---|---|---|---|
| P0 | Better Auth production schema mismatch | fixed by this task (code); blocked for Production | `src/lib/auth-db-readiness.ts`, `scripts/auth-db-preflight.mjs`, `/api/health`, migrations `20261202000001`, `000004`, `000006`; owner must run Preview/Production preflight and confirm migration/role |
| P1 | R2 cleanup dry-run mutated queue/cursor/objects | fixed by this task | `src/lib/storage/cleanup-runner.ts`, cron route, migration `20261202000009`, `tests/unit/storage-cleanup-runner.test.mjs` |
| P1 | Registration failures all reported as duplicate email | fixed by this task | `src/lib/auth-errors.ts`, `src/lib/auth.ts`, registration action, `tests/unit/auth-errors.test.mjs` |
| P1 | Owner activation delivery/link safety | already fixed and re-verified | `src/lib/auth.ts`, platform actions; links are mailed and never returned/rendered |
| P1 | Auth lifecycle coverage/tautological assertion | fixed by this task / external browser portion blocked | `tests/db/better-auth.test.mjs`, readiness/error tests; real SMTP/browser lifecycle remains owner action |
| P1 | Health checked only app DB and leaked raw errors | fixed by this task | sanitized dual-pool readiness route and readiness tests |
| P1 | Stale Supabase/Drizzle/bootstrap operational paths | fixed by this task | Drizzle artifacts removed after `git grep` proved no active reference; `db/migrations` documented as canonical; historical docs marked retired |
| P2 | Runtime/migration URL and TLS ambiguity | fixed by this task; live TLS blocked | `.env.example`, `FRESH-START.md`, Neon operations doc; Preview `verify-full` test required |
| P2 | CI/Vercel Node mismatch | fixed by this task; Vercel setting blocked | Node 22 in package engines and CI; owner must select Node 22 in Vercel |
| P2 | Vercel Production SSO/deployment protection | blocked by external access/approval | exact owner setting documented in Neon operations; no setting changed |
| P2 | SMTP/Beem/R2/AzamPay variable readiness | fixed by this task (names/diagnostics); live providers blocked | `.env.example`, sanitized health checks, provider docs/tests |
| P2 | Legacy/typo environment keys | confirmed absent from active runtime | active code uses `BETTER_AUTH_SECRET`, `CRON_SECRET`, `SCHOOL_WEBHOOK_SECRET`; `AUTH_SECRET`, `AUTH_PROVIDER`, `CON_SECRET`, `SCHOOL_WEBHOOK_SECRRET` occur only in explicitly historical material or not at all |
| P2 | Reconciliation schedule/comments/runtime history | already fixed and locally verified; live run history blocked | `.github/workflows/reconcile-payments.yml`, `vercel.json`, operations doc, reconciliation tests |
| P2 | Historical `settlement_service` / `run_late_fees_all()` errors | already fixed and verified on disposable DB; Production migration blocked | migrations `20261130000012`–`000015`, late-fee route, DB payment/fee tests |
| P2 | Branch protection/governance | blocked by GitHub permission | API returned 403; owner recommendations belong in final report; no setting changed |
| P2 | Secret/history scan | configured; hosted result pending current PR | pinned Gitleaks GitHub action and tracked-env/credential gates in CI; never disclose findings' values |

## Earlier remediation re-verification

1. Evidence provenance: migration `20261202000005`, unmatched-payment DB tests.
2. Separate school/platform queues: DAL/pages under `finance/unmatched-payments` and `platform/unmatched-payments`, migrations `000005/000008`, DB tests.
3. Separate auth pool/role: `src/db/auth.ts`, Better Auth config, migration `000006`, auth preflight and DB tests.
4. Verification/owner activation: Better Auth hooks and `src/lib/auth.ts`; platform actions never expose links.
5. Forward migrations: `scripts/lib/migrate.mjs`, upgrade verifier; removed bootstrap and Drizzle paths.
6. Persistent atomic TOTP replay: migration `000006`, Better Auth session hook, concurrent DB test.
7. POST reauthentication: `src/app/(auth)/reauth`; unsafe route removed.
8. Shared password policy: `src/lib/password-policy.ts`, registration/reset actions.
9. Storage lifecycle: migration `000007/000009`, file DAL, cleanup runner/route, unit/storage tests.
10. CI gates: `.github/workflows/ci.yml` covers install, types, lint, unit, migration/preflight/upgrade, DB, storage, RLS, secret scan, audit and build.
