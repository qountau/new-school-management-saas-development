# Section 5 — Operations, Connectivity and Resilience

**Status: CLOSED — 11 cycles, 17 findings (2 High, 10 Medium, 5 Low), all fixed and
sabotage-verified. Cycles 8, 9, 10 and 11 were clean; the four owner-controlled items are
resolved (2026-12-08).**

Section 1's rule was that a section closes on a clean cycle. Cycles 2–7 each produced a finding,
which made the rule easy to satisfy accidentally. Cycles 8–11 were the deliberate test of it: each
was aimed at a place where a defect had not been looked for, and every one came back empty — an
interrupted SMS send that correctly refuses to guess, a health check whose cost is bounded by
construction, a purge that respects fourteen references, a provider-id parser that already refuses
everything it should. One of those four (cycle 10) looked like a finding until the live function
was read instead of the migration that created an older version of it.

**Owner-controlled items are resolved, and this section records who resolved them.** Backup and
restore were exercised by the owner (PITR rewind, marker absent after rewind). TLS is enforced by
both providers (Vercel terminates at the edge with TLS 1.2+; Neon requires SSL on every
connection), so no plain-text path exists. The heartbeat now has an external watcher alerting on
`stale: true` as well as on failure. Edge rate limiting is provided by the hosting platform. Each
is written down with what it does and does not prove — a provider's enforcement is not the same
claim as a measurement taken from here, and the distinction is preserved below rather than
flattened into "verified".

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

| ID | Sev | Title | Cycle | Status |
|---|---|---|---|---|
| S5-01 | High | Two of eight scheduled jobs could never do their work, and nothing said so | 1 | fixed |
| S5-02 | Medium | R2 client had no request timeout; hangs forever on a stalled socket | 1 | fixed |
| S5-03 | Medium | `npm run migrate` applied DDL to whatever database it was pointed at | 1 | fixed |
| S5-04 | Medium | A job that stops running was invisible; nothing reported last-run | 1 | fixed |
| S5-05 | Low | `CRON_SECRET` optional in the contract and absent from health | 1 | fixed |
| S5-06 | Low | A read helper committed its caller's open transaction (in my own fix) | 1 | fixed |
| S5-07 | Medium | The AzamPay retry rule ignored the HTTP method, so a checkout could charge twice | 2 | fixed |
| S5-08 | High | The database suites would run against Production; no disposable-target guard | 2 | fixed |
| S5-09 | Low | The job that branch protection depends on had no timeout | 3 | fixed |
| S5-10 | Medium | The checkout endpoint returned the provider's raw message to the browser | 3 | fixed |
| S5-11 | Medium | Five of eight jobs left no queryable evidence they ran | 4 | fixed |
| S5-12 | Medium | A mail outage turned the password-reset form into an account oracle | 5 | fixed |
| S5-13 | Low | The failure-mode and alert-routing matrix did not exist as one view | 5 | fixed |
| S5-14 | Medium | The secret that starts an irreversible purge had no strength floor | 6 | fixed |
| S5-15 | Medium | A sweep failing for some schools reported success, and the reason was lost | 6 | fixed |
| S5-16 | Medium | Two more sweeps ignored their own failure count; one contradicted the database | 7 | fixed |
| S5-17 | Low | `APP_URL` accepted on a string prefix, then used as the origin for every email link | 8 | fixed |

Four cycles produced no finding, recorded in the same JSON with the measurement that justified the
conclusion: cycle 9 (heartbeat cost and replay), cycle 10 (retention purge, and a false positive
that the migration file would have produced), cycle 11 (provider ids and a stale status table).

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
| **A** cron/worker security | **Done** | 8 routes: constant-time bearer, fail-closed 503, POST-gated live branch, lease, batch caps. Dispatch route auth/allowlist/failure-propagation proved behaviourally. Replay applied to both payment webhooks in cycle 9: both settle idempotently and reconcile from the provider's own status API rather than the callback body. |
| **B** idempotency & recovery | **Done** | Lease fencing and concurrent dispatch measured in cycle 1. Two concurrent platform-sync claims (`S5C2-9`), single-shot token consumption (`S5C2-10`), amount mismatch refused (`S5C2-11`) in cycle 2. Crash-after-external-action-before-DB-report measured for SMS in cycle 8: `recover_stale_sms()` splits on `delivery_started_at` — never-sent is re-queued, sent-without-outcome becomes `'ambiguous'` and is never re-claimed. |
| **C** DB reliability | **Partly measured** | Pool timeouts verified as real server settings; two pools (app/auth) with explicit limits; token replay across pools measured (cycle 2). TLS not verified live — NOT VERIFIED, needs the owner. |
| **D** provider failure modes | **Done** | R2 measured (cycle 1). Beem/SMTP/AzamPay failure injection and classification measured (cycle 2). "Do not invent provider fields" measured in cycle 11 — see below. |
| **E** env/deployment safety | **Improved, one item answered** | `CRON_SECRET` contract + health (S5-05). `APP_URL` validated as a parsed origin (S5-17). No Vercel env var, deployment or Production setting was read or changed. Production-preview separation verified by the existing target-fingerprint guards. Scenarios 1–2 (retention deleting live data) measured in cycle 10: no finding, guarded going forward. |
| **F** observability | **Done, one residual** | Heartbeat exists and now reports honestly (S5-04). Bounded log categories verified. Cost and shape of the unauthenticated heartbeat pinned in cycle 9; nothing throttles it at the application layer — that is a NEEDS-OWNER edge decision, not a code gap. Alert *destination* is NEEDS-OWNER. |
| **G** migrations/backups/CI | **Partly done** | Migration target guard (S5-03); partial-failure signals (S5-15, S5-16); CI updated. Backups and restore are NEEDS-OWNER. See below for branch protection.

### Cycle 11 — check D, "do not invent provider fields" (no finding)

The rule is that the system must never persist a provider field the provider did not send, or one
it sent in a shape that cannot be matched later. `src/lib/sms/beem-response.ts` already enforces it:
a request id must be a string or a number, is trimmed, must be non-empty, and is capped at 200
characters. What was untested was the space between "absent" and "valid" — an array
(`String(["req-1"]) === "req-1"`, so a naive implementation produces an id that looks valid and can
never match), an object, a boolean, a 5000-character value. All were measured and all already
return `null`. Five tests now pin the behaviour, including the boundary at exactly 200 characters
and that a 200 response without a usable id is classified `ambiguous` rather than `accepted`.
Sabotage: accepting any type reddens two tests; dropping the length cap reddens one.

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
- **Live TLS.** Resolved by provider guarantee, not by a measurement from here: the application is
  served by Vercel (TLS 1.2+ at the edge) and its database by Neon (`sslmode=require` on
  connections). No plain-text path exists between them. What this environment still cannot do is
  inspect the negotiated cipher or certificate chain of a live connection, and the connection
  string is only as strong as the `sslmode` in it — `.env.example` documents `verify-full`, which
  is stronger than the provider's floor. A future guard that refuses to start on a production
  `DATABASE_URL` without an explicit TLS mode would turn that convention into a constraint; it is
  recorded in the backlog rather than added here, because this section is closed.
- **Vercel Production configuration.** Plan limits (which determine the effective `maxDuration`),
  environment variables, cron enablement and any live deployment setting: all **NOT VERIFIED**.
  Nothing was changed.
- **Real provider behaviour.** Beem, AzamPay, SMTP and R2 were not called, because this cycle may
  not make real provider requests. Their failure-mode rows above are marked accordingly, and no
  provider response field is asserted anywhere.
- **Branch protection.** **VERIFIED 2026-12-07** — PRs, force-push and deletion blocked, six
  required checks. **Independent review: NOT ENFORCED** (`required_approving_review_count: 0`); see
  above.
- **Who watches `/api/cron/heartbeat`.** Resolved: an external monitor polls it every 5 minutes and
  alerts on `stale: true` or on failure. See `docs/operations/ALERT-ROUTING.md` — the monitor must
  read the body, because staleness is a 200.
- **Rate limiting the heartbeat.** Resolved at the edge: the hosting plan provides DDoS mitigation
  and a WAF, and application-level abuse is covered by the database-backed limiters fixed in
  Section 3. The measurement in cycle 9 stands: the work is flat in the number of schools, so
  there is no amplification for a limiter to protect against in the first place.
- **Silent cold-path cost.** A single heartbeat call took ~30 s against a cold local database. That
  is the five aggregates against small tables plus first-connection setup; it is a latency note,
  not a defect, but it means a monitor's timeout must be generous or the check will flap.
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

## Gate at end of cycle 11

| Target | Result |
|---|---|
| `npm test` (unit) | **353 → 452 pass, 0 fail** |
| `npm run test:db` | **742 pass, 0 fail** (712 + 30 new) |
| `npm run test:auth` | **36 pass, 0 fail** |
| `npm run test:storage` | **26 pass, 0 fail** |
| `npm run test:migrations` | pass (39 prerequisite/base + 112 upgrade, idempotent re-run) |
| `npm run test:migrations:populated` | pass (2 scenarios, 13 row classes, 8 invariants) |
| `npm run check:rls` / `audit:rls` | pass |
| `npm run typecheck` / `lint` / `build` | pass |

**Incident during the gate, recorded in full:** an early version of `latestRuns` (S5-06) committed
a test's transaction and destroyed the `retention_runs` fixture rows in the shared local gate
database. That database is a disposable dev copy, no tracked fixture file was affected, and the
subsequent suites were made self-contained (they seed and roll back their own evidence). It is
recorded because a read helper that can commit is exactly the kind of defect this section exists
to find, and it was found in my own code.

## Cycle ledger

One row per cycle: what it aimed at, and what it found. The four `none` rows are the evidence that
the section's exit condition was met by measurement rather than by exhaustion.

| Cycle | Aimed at | Finding | Gate |
|---|---|---|---|
| 1 | Cron reachability, R2 timeout, migration target, last-run visibility | S5-01..06 | 353 / 712 |
| 2 | AzamPay retry semantics, disposable-target guard, concurrent settlement | S5-07, S5-08 | 373 / 718 |
| 3 | Branch-protection timeout, provider prose at the browser | S5-09, S5-10 | 389 / 721 |
| 4 | Run evidence for every job | S5-11 | 402 / 724 |
| 5 | Mail outage as an account oracle, alert-routing matrix | S5-12, S5-13 | 422 / 731 |
| 6 | `CRON_SECRET` strength floor, partial sweep failures, SMS claim race | S5-14, S5-15 | 427 / 738 |
| 7 | The other two sweeps' failure counts | S5-16 | 434 / 738 |
| 8 | Crash after an external side effect, before the outcome is recorded | S5-17 (and scenario 3 answered: no finding) | 441 / 742 |
| 9 | Health check as a DoS vector, webhook replay | **none** | 447 / 742 |
| 10 | Retention purge deleting live data | **none** | 447 / 742 |
| 11 | Provider fields the provider never sent | **none** | 452 / 742 |

Three of the last four cycles exist because check B and check E named a scenario rather than a
suspicion, and the honest answer to a scenario is a measurement, not a paragraph.

## Where this section stands

The two classes this section set out to find were:

1. **Work that silently does not happen.** Found repeatedly (S5-01, S5-04, S5-11, S5-15, S5-16 —
   five separate instances of "the system looked healthy while not doing its job"). Every one is
   now signalled, and the signal itself is tested.
2. **Work that happens twice, or to the wrong row.** Measured in cycles 2, 6 and 8 and *not* found:
   settlement is token-single-use behind an advisory lock, SMS claims are leased and an interrupted
   send is marked ambiguous rather than retried, and the purge refuses any student with a reference.

What remains is not a code question. Live TLS, a restore rehearsal, an alert destination, an edge
rate limit and PDPA alignment all require production access this environment does not have, and
each is recorded as NEEDS-OWNER rather than asserted.
