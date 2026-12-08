# Section 5 deep audit — Operations, Connectivity and Resilience

**Baseline:** `72ea17b` (Section 2 closed, the owner's two decisions implemented).
**Scope:** (1) every worker fails closed without the secret and the dispatcher cannot be tricked;
(2) two workers at the same millisecond cannot double-process; (3) a provider outage parks the job
safely instead of crashing or losing data; (4) no test or preview environment can reach the
production database; (5) logs leak no PII, secrets or raw provider payloads.

**Stop condition:** two consecutive clean cycles (no new Critical/High/Medium). Low/Info recorded.

Every finding below was produced by execution — a real server on `:3099` with a real
`CRON_SECRET`, real curl, real database — not by reading the source. Where a claim could only be
established with a stand-in (an S3 stub, a black-holed socket) the entry says so.

---

## Cycle 1 — 3 findings, all fixed and sabotage-verified

### How the probing was set up

`next start` on `:3099` with `NODE_ENV=test`, a 48-character `CRON_SECRET`, and an S3-compatible
stand-in on `:8197` (one object, one page) so a live cleanup sweep could actually complete. A second
socket on `:8198` accepted TCP connections and never answered, to model a provider that hangs.

---

### S5-C1-01 — High — `r2-cleanup` never checked the secret's length, and ran live work with a weak one

**How it was found.** With `CRON_SECRET=short-secret` every route answered `503 CRON_SECRET is not
configured correctly` — the shared guard doing its job — except one:

```
$ curl -s -o /dev/null -w "%{http_code}\n" -H 'Authorization: Bearer short-secret' \
    'http://127.0.0.1:3099/api/cron/r2-cleanup?dry_run=false'
500
$ tail -2 /tmp/s5weak2.log
[worker] execution failed { worker: 'r2-cleanup', category: 'internal-failure' }
```

`500 Cleanup failed` is not an auth answer: the request had already passed the guard.

**The exposure, measured with a 15-character secret.** Restarting with
`CRON_SECRET=guessable15char` and a working bucket:

```
$ curl -s -X POST -H 'Authorization: Bearer guessable15char' \
    'http://127.0.0.1:3099/api/cron/r2-cleanup?dry_run=false'
{"success":true,"dry_run":false,"objects_scanned":1,"objects_deleted":1,...,"run_id":16}

storage_cleanup_runs count   15 -> 16
worker_leases('r2-cleanup')  taken
```

A guessable secret performed a **live delete sweep**: it listed the bucket, deleted an orphan, wrote
its run row and took the worker lease.

**Cause.** Finding S5-14 added the strength floor to `src/lib/cron/auth.ts` and converted nine
routes. `r2-cleanup` kept its own copy — `if(!secret)…; if(!bearerMatches(...))` — which checks
presence and equality but never length. And the regression test that was supposed to catch exactly
this read:

```js
assert.ok(!/const secret = process\.env\.CRON_SECRET/.test(src))
```

`r2-cleanup` writes it without spaces (`const secret=process.env.CRON_SECRET;`), so the one
unconverted route passed the check. A text test with one space in the wrong place.

**Fix.** `src/app/api/cron/r2-cleanup/route.ts` now calls `authorizeCron(req)` and returns
`auth.status`/`auth.error`. Whole decision replaced, not patched around.

**Sabotage.** Old two-line auth restored, same 15-character secret:

```
{"success":true,"dry_run":false,"objects_deleted":1,...,"run_id":16}
run rows 15 -> 16
```

Restored: `503 CRON_SECRET is not configured correctly`, run rows unchanged, storage never touched.

**Regression tests.** `tests/unit/section5-cycle5-cron-secret-strength.test.mjs` S5C5-4 now matches
whitespace-insensitively, requires `authorizeCron(` on every route, forbids any route deciding on
`CRON_SECRET` itself or calling `bearerMatches(`, and adds S5C5-4b pinning the heartbeat as the one
deliberate unauthenticated exception. `section4-cycle12-cleanup-cron.test.mjs` C12-4 was pinning the
old local guard; it now asserts the shared one (and its execution harness stubs the guard's real
contract: 503 for missing/short, 401 for wrong, ok only for a 32+ character match).

---

### S5-C1-02 — High — a slow storage provider made the cleanup worker die silently with its run stuck at `running`

**How it was found.** Pointing storage at a socket that accepts and never answers, then running a
live sweep. No response for 85 s; the server never logged a failure; the database said:

```
storage_cleanup_runs  id=19  status='running'   (still 'running' minutes later)
worker_leases         r2-cleanup held for its full 120 s
next run              {"skipped":true,"reason":"cleanup-already-running"}
```

Nothing ever finished run 19. Worse, the health check treats `running` as in-progress, so a
permanently broken worker reports as healthy.

**Cause, measured directly.** The S3 client is bounded (4 s connect, 8 s request, 3 attempts), and
one `remove()` against the black hole costs:

```
threw after 24115 ms: TimeoutError ETIMEDOUT ... exceeded the configured 8000 ms request timeout
```

A live sweep claims 20 queued deletions (268 are queued in this database) and calls `remove()` once
each, **serially**: 20 × 24 s ≈ 480 s. The route's `maxDuration` is 60 s, so the platform kills the
process mid-sweep — after which nothing can write the run's final status.

**Data safety.** Nothing is lost: `deletion_attempts` is capped at 10 and rows return to `failed`
for the next run. The defect is that the job dies instead of parking itself, and says nothing.

**Fix.** `src/lib/storage/cleanup-runner.ts` gains a time budget (`DEFAULT_TIME_BUDGET_MS`,
12 000 ms) checked *between* provider calls and *before* the listing (which is itself a provider
call and can cost the same 24 s). When it is exhausted the sweep stops claiming deletions, writes
its run as **`partial`** — never `completed` — releases the lease, and reports `outOfTime`. The
route surfaces this as `out_of_time` in its JSON.

The first budget tried was 40 s, and the live re-measure showed why it was wrong: **72 s end to end**
(the deletion loop plus a listing that ran after the budget had already gone). 12 s + one worst-case
call = 36 s, comfortably inside 60 s.

**Measured after the fix**, same black-holed socket:

```
{"success":false,"dry_run":false,"failures":1,"deletion_retries":20,
 "has_more":true,"run_id":22,"out_of_time":true}
ELAPSED=24s
storage_cleanup_runs id=22 status='partial' completed_at set
worker_leases('r2-cleanup') released
```

Against the healthy stub, the same code path still drains the queue and reports
`out_of_time:false`, `run_id:23`, 200. The budget is a bound, not a throughput ceiling.

**Sabotage.** Budget check removed → `S5C1-02 a provider costing 24 s per call no longer runs into
the platform limit` fails (it attempts all 20 deletions and never reports `outOfTime`). Restored → 7/7.

**Regression tests.** `tests/unit/section5-cycle1-cleanup-budget.test.mjs` drives the real runner
with a fake clock: slow provider (≤2 attempts, `partial`, lease released, work left queued), fast
provider (all 20, `completed`), empty queue, listing phase skipped when the budget is gone, and the
worst case asserted to fit inside the route's `maxDuration`. Plus two invariants: a skipped run
opens no run row and touches no deletions, and the route must report `out_of_time`.

---

### S5-C1-03 — Medium — the migration escape hatch admitted a production host

**How it was found.** `DATABASE_TARGET_FINGERPRINT` gates `npm run migrate` correctly — a wrong
fingerprint is refused, and the local database's fingerprint applied to a remote host is refused.
But with **no** fingerprint and the repository's own gate variable set:

```
$ DATABASE_URL_UNPOOLED=postgres://u:p@ep-prod-abc123.us-east-2.aws.neon.tech/school \
  MIGRATION_ALLOW_UNVERIFIED_TARGET=1 node scripts/migrate.mjs
Connection terminated unexpectedly
```

It reached the production host and tried to connect. `MIGRATION_ALLOW_UNVERIFIED_TARGET=1` lives in
this project's own gate environment and in CI configuration — precisely where a stale `=1` survives
— and a `.env.local` exported into the shell is how the production URL arrives in the same process.

**Fix.** `scripts/migrate.mjs`: the acknowledgement now covers a **local** target only (loopback,
`localhost`, `.local`, `postgres`, RFC 1918). Anything else needs a fingerprint.

```
ack + prod host  -> MIGRATIONS REFUSED: MIGRATION_ALLOW_UNVERIFIED_TARGET only applies to a local
                    database, and this target is not local. Nothing was applied.
local + ack      -> done: 0 migration(s) applied
```

The refusal names the target *family*, never the host or endpoint id.

**Sabotage.** The locality branch disabled → the same command is accepted again; 1 test red.
Restored → 6/6.

**Regression tests.** `tests/unit/section5-cycle1-migration-target.test.mjs` spawns the real
runner: remote + ack refused, remote host never printed, no-ack still refused, local frictionless,
mismatched fingerprint refused regardless of ack, and private-range CI targets still allowed.

---

### Items that produced no finding in cycle 1

**Every other worker fails closed (scope item 1).** With no secret, a 48-character wrong secret, and
a short secret, all of `retention`, `invoices`, `sms`, `reminders`, `late-fees`, `platform-sync`,
`platform-renewals` answer `401`/`503` and do no work. `heartbeat` is unauthenticated on purpose
(it reports freshness only, in a read-only transaction) and is pinned by a test.

**The dispatcher cannot be tricked (scope item 1).** Static `JOBS` table; the target is never taken
from the request. Measured: `job=../../etc/passwd`, `job=sms` (a real route that is not a dispatcher
job), and the prototype keys `constructor`/`__proto__`/`toString` all answer
`400 {"error":"Unknown job","allowed":["retention","r2-cleanup"]}`; `GET` is `405`; a POST with no
`job=` runs exactly the two allowed jobs and reports each outcome.

**Two workers at the same millisecond (scope item 2).** Ten concurrent `try_acquire_worker_lease`
calls on one name: **exactly one token**, no errors. Six concurrent live `r2-cleanup` POSTs: one ran
(`run_id` +1), five returned `cleanup-already-running`. Lease expiry is sound: after a crashed
worker's lease ages out, a new worker acquires it, and the old worker's stale
`release_worker_lease` returns `false` without freeing the successor's lease. Bounds are enforced
(`seconds` outside 30–3600 → `22023`; a malformed lease name → `22023`).

**Log leakage (scope item 5).** Reviewed every log call in the cron routes and the libraries they
reach. All of them emit a fixed category, a job name, or counts: `logWorkerFailure` reduces an error
to one of four categories plus an allowlisted SQLSTATE; the SMS dispatcher logs `messageId` and a
category but never the phone number or body; the platform worker logs
`reconciliationErrorCategory(e)`; the cron guard logs a category and the minimum length, never the
secret. No `error.message`, no connection string, no provider payload. The one place a raw value
appears is `[cron] CRON_SECRET is too short` plus the *minimum* (32) — which is policy, not secret.

**No test or preview environment can reach production (scope item 4)** — apart from S5-C1-03.
`npm run test:db` preloads `tests/db/require-disposable-target.mjs`, which refuses any `DATABASE_URL`
whose host is not loopback/private/`.local`, fails closed on an unparseable URL, and requires the
deliberate phrase `i-understand-this-database-is-disposable` to override. `/api/health`,
`verify:neon-runtime` and the auth preflight all consult `DATABASE_TARGET_FINGERPRINT`.

**Provider failure modes (scope item 3)** — apart from S5-C1-02. A storage failure inside
`executeCleanup` marks the run `failed`, releases the lease and answers 500 with a fixed message; the
AzamPay/BEEM timeouts are bounded by the same SDK/HTTP configuration.
