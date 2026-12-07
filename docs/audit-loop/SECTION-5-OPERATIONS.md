# Section 5 — Operations, Connectivity and Resilience

**Status: OPEN — cycle 1 complete (6 findings: 1 High, 3 Medium, 2 Low; all fixed and
sabotage-verified).** Not closed. Cycle 2 and a second consecutive clean cycle are still required
before this section can close.

Baseline: `9ccd3061cc66e819ba8bbb73e636a2bbd337a696`, branch
`arena/d5b46d4e-new-school-management-saas-dev`. Every measurement below was taken on this
machine against a disposable local PostgreSQL 16 database and a production build (`next start`,
`:3515`). No provider was called. No Production setting, environment variable, deployment or
restore was touched.

## The headline

The system's *failure* paths were in good shape and its *non-execution* paths were not. Every
worker already failed closed, logged a bounded category, claimed work through a lease and
recorded a run. Then:

- Two of the eight scheduled jobs **could not run their real work at all**, because the scheduler
  invokes with GET and the jobs were (correctly) made POST-only. They answered `200` every night.
- A stalled R2 socket **never timed out**, so the worker that hit it never returned to report
  anything.
- The migration runner would apply DDL to **whatever database it was pointed at**.
- Nothing could answer **"when did this job last run?"**, so a scheduler that stopped was
  invisible — and `CRON_SECRET`, without which every job is a 503, was optional and unmonitored.

None of these produce a red build, a failed request or a thrown error. They are the class of
failure where the system quietly stops doing work while looking healthy, which is why the
section's exit condition is about *demonstrated* failure modes and not about defensive code
existing.

## Findings

| ID | Sev | Title | Status |
|---|---|---|---|
| S5-01 | High | Two of eight scheduled jobs could never do their work, and nothing said so | fixed |
| S5-02 | Medium | R2 client had no request timeout; hangs forever on a stalled socket | fixed |
| S5-03 | Medium | `npm run migrate` applied DDL to whatever database it was pointed at | fixed |
| S5-04 | Medium | A job that stops running was invisible; nothing reported last-run | fixed |
| S5-05 | Low | `CRON_SECRET` optional in the contract and absent from health | fixed |
| S5-06 | Low | A read helper committed its caller's open transaction (in my own fix) | fixed |

Detail, evidence and per-finding sabotage results: `docs/audit-loop/section5-findings.json`.

## Cycle 1 measurements

### Cron reachability (S5-01)

| Path | Method | Result on the live schedule before | After |
|---|---|---|---|
| `/api/cron/retention` | GET | `dry_run: true` — report only | not scheduled directly |
| `/api/cron/retention` | POST `?dry_run=false` | live, but **unreachable** from `vercel.json` | reached via dispatch |
| `/api/cron/r2-cleanup` | GET | `dry_run: true` | not scheduled directly |
| `/api/cron/dispatch` | GET | did not exist | **405** |
| `/api/cron/dispatch` | POST, no secret / wrong secret | — | **401** / **401** |
| `/api/cron/dispatch` | POST, unknown job | — | **400** + allowlist |
| `/api/cron/dispatch` | POST, valid secret | — | **502** when a child failed, with per-job status |

Authority for the GET claim: Vercel documents that "Path schedules send a POST request by
default, but Cron Jobs send GET" and that `crons` is the legacy shape
(`vercel.com/docs/schedules/migrate-from-cron-jobs`). Independent confirmation that a GET-only
scheduler cannot drive a POST-only route appears in a public issue where a project hit exactly
this: "Vercel Cron sends a GET with Authorization: Bearer <CRON_SECRET>, so it can't call the
endpoint as it stands."

### Concurrency, replay and recovery (measured)

| Scenario | Method | Result |
|---|---|---|
| Two simultaneous dispatches of the same job | two concurrent `POST ?job=retention` | both answered 200; **one** wrote `retention_runs` rows (5 rows, one timestamp); the other returned the lease-skip path |
| Lease held, second acquire attempted | `try_acquire_worker_lease` | second returns `null` — blocked |
| Crash before any action (lease never released) | lease expired by backdating | re-acquirable after expiry — not stuck |
| Stale holder after expiry, new holder active | `release_worker_lease(name, stale_token)` | returns **false**; the new holder still owns the lease — fencing holds |
| Dependency outage mid-dispatch | r2-cleanup unreachable | dispatcher answered **502**, child reported `failed` — an outage was never reported as success |
| Live purge executes only on POST | POST `?dry_run=false` via dispatch | `retention_runs.dry_run = false` (row 59, `archived-students`, completed) |

Leases are fenced by token: `release_worker_lease` deletes only `where lease_name = … and
lease_token = …`, so a stale holder cannot cancel the live lease.

### R2 timeout (S5-02)

| Configuration | Outcome against a socket that accepts and never answers | Elapsed |
|---|---|---|
| As shipped | still pending, killed by harness | **> 120 s** |
| `requestTimeout` only | still pending, killed by harness (SDK logs a warning) | > 30 s |
| `requestTimeout` + `throwOnRequestTimeout` | `TimeoutError` / `ETIMEDOUT` | 3.0 s (probe) |
| Final budget (4 s connect, 8 s request, 3 attempts) | `TimeoutError` / `ETIMEDOUT`, 3 attempts | **24.1 s** |

The attempt count matters: with `requestTimeout` 15 s and the default 3 attempts, one stalled
delete took **45.1 s** — three quarters of the cleanup cron's 60 s budget on a single object. The
budget is now pinned as a product and asserted as one.

### Heartbeat (S5-04), measured on a production build

```
GET /api/cron/heartbeat → 200, cache-control: no-store
{"status":"stale","stale_jobs":["invoices"],"jobs":[
 {"job":"retention","last_run_at":"2026-12-06T20:16:09.184Z","last_status":"completed","age_hours":0,"stale":false},
 {"job":"r2-cleanup","last_run_at":"2026-12-06T18:34:59.909Z","last_status":"failed","age_hours":1,"stale":false},
 {"job":"invoices","last_run_at":null,"last_status":null,"age_hours":null,"stale":true}]}
```

A job with no evidence is `null` and stale, not fresh. No tenant, host, role or credential is in
the response. `ops_job_heartbeat()` is executable by `service_role` only — `authenticated`, `anon`
and `maintenance_service` are all measured `false`.

### Migration target guard (S5-03), measured

| `DATABASE_TARGET_FINGERPRINT` | Outcome |
|---|---|
| correct 64-hex value | proceeds (`done: 0 migration(s) applied`) |
| wrong 64-hex value | `MIGRATIONS REFUSED … does not match` |
| malformed (`nothex`) | refused |
| unset, no acknowledgement | `MIGRATIONS REFUSED … cannot prove which database` |
| unset, `MIGRATION_ALLOW_UNVERIFIED_TARGET=1` | proceeds (CI path) |

Zero occurrences of the URL password in any refusal.

## Failure-mode matrix

| Dependency / job | Expected behaviour | Actual (measured) | Recovery | Alerting |
|---|---|---|---|---|
| PostgreSQL — connection refused | worker fails closed, no partial write | `logWorkerFailure` → `database-unavailable` | next scheduled run | 5xx + heartbeat `age_hours` grows |
| PostgreSQL — statement timeout | bounded, retryable | `statement_timeout` 20 s verified as a server setting on both pools | retry | `timeout` category |
| PostgreSQL — pool exhausted | request waits ≤ 10 s then fails | `connectionTimeoutMillis` 10 000 | next request | 5xx |
| Beem (SMS) | 4xx = permanent, 5xx/timeout = retry | NOT VERIFIED — no provider call made in this cycle | outbox retry | outbox failures |
| SMTP | mandatory STARTTLS, bounded connect/greeting/socket | MEASURED earlier (auth suite, 10 s/10 s/20 s) | retry | health `mail` |
| R2 — stalled socket | bounded failure | **24.1 s → TimeoutError** (was: never) | cleanup retry, bounded attempts | `r2-cleanup` 500 + heartbeat stale |
| R2 — not configured | clean 500, no partial state | MEASURED: `{error:"Cleanup failed"}`, `internal-failure`, no audit row written | operator fixes config | 5xx |
| AzamPay | bounded request, ambiguous → needs_review | NOT VERIFIED — no provider call made | reconciliation | `platform-sync` tally |
| Scheduler — sends GET only | job must still run | **was broken (S5-01)** | dispatch route | heartbeat |
| Scheduler — stops entirely | visible | heartbeat reports stale (no poller deployed: NEEDS-OWNER) | reactivate | **NEEDS-OWNER** monitor |
| Migration — wrong target | refuse before DDL | refused | operator corrects env | CI |

## Check A–G status

| Check | Status | Note |
|---|---|---|
| **A** cron/worker security | **Done for this cycle** | 8 routes: constant-time bearer, fail-closed 503, POST-gated live branch, lease, batch caps. New dispatch route auth/allowlist/failure-propagation proved behaviourally. Re-audit in cycle 2. |
| **B** idempotency & recovery | **Partially measured** | Lease fencing, concurrent dispatch, and dependency-outage reporting measured. Two concurrent platform-sync settlements and crash-after-external-action-before-DB-report are still to be measured (cycle 2). |
| **C** DB reliability | **Partially measured** | Pool timeouts verified as real server settings; two pools (app/auth) with explicit limits; TLS not verified live (NOT VERIFIED). `SET ROLE` leakage still to be probed (cycle 2). |
| **D** provider failure modes | **In progress** | R2 measured. Beem/SMTP/AzamPay failure injection and the "do not invent provider fields" check are cycle 2. |
| **E** env/deployment safety | **Improved** | CRON_SECRET contract + health (S5-05). No Vercel env var, deployment or Production setting was read or changed. Production-preview separation verified by the existing target-fingerprint guards. |
| **F** observability | **Partially done** | Heartbeat exists; bounded log categories verified; alert *destination* is NEEDS-OWNER. |
| **G** migrations/backups/CI | **Partially done** | Migration target guard (S5-03); CI updated; see below for branch protection. |

## Branch protection — now enforced (owner action, verified 2026-12-07)

At the time of cycle 1, `gh api .../rules/branches/master` and `.../rulesets` both returned `[]`
on a public repository where this token reports `admin: true` — a real observation, not a
permission artefact. Recorded as NEEDS-OWNER and deliberately **not** acted on by this audit.

The owner has since applied a repository ruleset. Re-read on 2026-12-07, `master` now enforces:

| Rule | Present | Note |
|---|---|---|
| Pull request required before merge | **yes** | direct pushes to `master` are blocked |
| Deletion of `master` | **blocked** | |
| Non-fast-forward (force push) | **blocked** | |
| Required status checks | **yes** | `Required checks`, `Quality`, `Database and identity`, `Security and repository policy`, `Production build`, `Production browser acceptance` |
| Branch must be up to date before merge | **no** (`strict_required_status_checks_policy: false`) | a PR can merge without rebasing onto the latest `master`; the post-merge run on `master` is what catches a semantic conflict |
| Required approving review | **0** | **NOT ENFORCED.** A PR can be merged by its own author with no second human. The brief asks that independent review be verified, not merely documented — this one is not. |
| Code-owner review | no | |
| Required review-thread resolution | no | |

So the CI gates are now load-bearing (a red `Required checks` blocks the merge), but
**four-eyes review is not**: the same account that opens a PR can merge it. Recorded as
**NEEDS-OWNER**: either raise `required_approving_review_count` to 1+ with a second maintainer,
or accept single-maintainer merge as a conscious decision. This audit does not change repository
governance.

## CI review (check G)

Verified in `.github/workflows/ci.yml`:

- `permissions: contents: read` at workflow level; no job elevates it.
- Every third-party action pinned by full commit SHA with the version in a comment
  (`actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, `gitleaks-action`).
- `pull_request` with no secret-dependent step on fork PRs; the browser job needs no secrets.
- `concurrency` is set on the reconciliation workflow (`cancel-in-progress: false`) so overlapping
  ticks queue rather than double-run; `platform-sync` additionally claims with
  `FOR UPDATE SKIP LOCKED` + lease, so a queued duplicate cannot settle an order twice.
- Failure artifacts are retention-bounded (14 days) and the `::error::` annotation escapes
  `%`, CRLF and newlines before writing.
- `gitleaks` full-history scan, a tracked-`.env` check, a credential-shaped grep, an obsolete
  dependency/auth-fallback check, and `npm audit --audit-level=moderate`.
- `required-checks` fails when any gate is not `success` (including skipped or cancelled).

Added this cycle: `MIGRATION_ALLOW_UNVERIFIED_TARGET=1` on the three CI migration steps (so the
S5-03 guard does not break the disposable service container) and `CRON_SECRET` on the build job.

## NOT VERIFIED in this section

- **Backup and restore.** **Mechanism VERIFIED 2026-12-07** by an owner-run PITR drill: a marker
  inserted at ~10:39 was absent after rewinding the branch to 10:30 (0 rows), and the temporary
  branch was cleaned up. Still **NOT VERIFIED**: the retention window, restore duration, RTO/RPO
  figures, encryption/access detail, R2 object durability, and the forward-migration step on a
  restored branch. `docs/operations/BACKUP-AND-RESTORE.md` records exactly what the drill does and
  does not prove.
- **Live TLS.** No connection to a real Neon endpoint was made. TLS parameters and `sslmode` are
  not verified from here.
- **Vercel Production configuration.** Plan limits (which determine the effective `maxDuration`),
  environment variables, cron enablement and any live deployment setting: all **NOT VERIFIED**.
  Nothing was changed.
- **Real provider behaviour.** Beem, AzamPay, SMTP and R2 were not called, because this cycle may
  not make real provider requests. Their failure-mode rows above are marked accordingly, and no
  provider response field is asserted anywhere.
- **Branch protection.** **VERIFIED 2026-12-07** — PRs, force-push and deletion blocked, six
  required checks. **Independent review: NOT ENFORCED** (`required_approving_review_count: 0`); see
  above.
- **Who watches `/api/cron/heartbeat`.** The endpoint exists; the poller does not. **NEEDS-OWNER**.
- **PDPA 2022** alignment, backup retention and cross-border storage: **NEEDS-OWNER**. No legal
  conclusion is drawn.

## Backlog added this cycle (not fixed, recorded)

1. `vercel.json` carries no per-job duration; the effective `maxDuration` is the plan default and
   is unverified (NEEDS-OWNER). Route-level `maxDuration` values are 60 (workers) and 120
   (dispatch).
2. The heartbeat covers `retention`, `r2-cleanup` and `invoices` — the jobs with run tables. `sms`,
   `reminders`, `late-fees`, `platform-sync` and `platform-renewals` have no last-run record, so
   the heartbeat cannot report them. Adding evidence for them is a schema change, not a route
   change.
3. `retention_lease()` is a vestigial function returning a constant string and is not used by the
   route; remove it in a forward migration to avoid a future misread.

## Gate at end of cycle 1

| Target | Result |
|---|---|
| `npm test` (unit) | **350 → 353 pass, 0 fail** |
| `npm run test:db` | **712 pass, 0 fail** (707 + 5 new) |
| `npm run test:auth` | **36 pass, 0 fail** |
| `npm run test:storage` | **26 pass, 0 fail** |
| `npm run test:migrations` | pass (39 prerequisite/base + 111 upgrade, idempotent re-run) |
| `npm run test:migrations:populated` | pass (2 scenarios, 13 row classes, 8 invariants) |
| `npm run check:rls` / `audit:rls` | pass |
| `npm run typecheck` / `lint` / `build` | pass |

**Incident during the gate, recorded in full:** an early version of `latestRuns` (S5-06) committed
a test's transaction and destroyed the `retention_runs` fixture rows in the shared local gate
database. That database is a disposable dev copy, no tracked fixture file was affected, and the
subsequent suites were made self-contained (they seed and roll back their own evidence). It is
recorded because a read helper that can commit is exactly the kind of defect this section exists
to find, and it was found in my own code.
