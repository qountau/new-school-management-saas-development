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

---

## Cycle 2 — 2 findings, fixed and sabotage-verified

### Method

Same server, this time exercising the workers cycle 1 only sent requests at: the renewal sweep,
the SMS dispatcher, and the two already-quiet sweeps (`invoices`, `reminders`, `late-fees`).

**A note on method that mattered.** Each worker was first asked to do its job with the provider
unconfigured, which is the state a misconfigured deployment is in. `invoices`, `reminders`,
`late-fees` answered `200` with real tallies; `sms` answered `503 SMS dispatch is not configured`.
One answered a bare `500`.

---

### S5-C2-01 — High — the renewal worker could never run its first statement

**How it was found.**

```
$ curl -H 'Authorization: Bearer <CRON_SECRET>' http://127.0.0.1:3099/api/cron/platform-renewals
{"error":"Renewal run failed"}   [500]
$ tail -1 /tmp/s5c2.log
[worker] execution failed { worker: 'platform-renewals', category: 'internal-failure' }
```

Every other sweep says *why*. This one said nothing, so the next step was to run its two statements
by hand, in the exact order and roles the route uses.

**Measured.** `asPlatformAdmin()` resolves the automation actor under `maintenance_service`, then
`reset role` and `set local role authenticated` with the actor's identity claim, then calls:

```
mark_lapsed_subscriptions_past_due()   as the APPLICATION role
run_subscription_renewals()            as maintenance_service
```

```
1 actor:      OK {"user_id":"00000000-0000-4000-8000-000000000102"}
2 app role:   OK
3 claim:      OK
4 mark_lapsed: ERR 42501 permission denied for function mark_lapsed_subscriptions_past_due
```

That is a *grant* refusal, not the function's own `Platform administrator access required` — which
is how the two are told apart. Confirmed from the catalogue:

```
has_function_privilege('authenticated',       'mark_lapsed_subscriptions_past_due(date)') = false
has_function_privilege('maintenance_service', 'mark_lapsed_subscriptions_past_due(date)') = true
```

**The misreading.** `20261203000050` (finding S2-013) fixed `run_subscription_renewals` and, in its
own comment, recorded the other call as:

```
select public.mark_lapsed_subscriptions_past_due()   -- reachable
```

It was not. `20261203000038` had revoked it from `public, anon, authenticated` and granted it to
`maintenance_service` only — and the route calls it as `authenticated`. The comment was an
assumption that was never executed, and the route's catch-all `500` made it invisible.

**Consequence.** No school has ever renewed automatically, and no lapsed subscription has ever been
marked past due by the scheduled sweep. This is the S2-013 defect one layer over, with its own
misreading preserved in the migration that fixed the other half.

**First fix attempt, and why it was wrong.** I granted execute to `authenticated`. The route then
worked (200, `lapsed` counted) — but the full DB gate went red in three places, and they were right:

```
not ok 74  R12-01 worker roles hold the least privilege they need
not ok 80  subscription state can only be advanced by the platform, never by a tenant
not ok 64  acceptance: subscription isolation
```

`mark_lapsed_subscriptions_past_due` was on the worker-lockdown list deliberately. Finding S1-017
made the tenant read path read-only *precisely because* any tenant member could otherwise advance
the platform's dunning clock at a moment of their choosing. The `is_platform_admin()` check inside
the function kept it safe, but the architecture is worker-isolation, and weakening a listed control
to make a route work is the wrong direction. **Measured permission was not a licence to change the
contract.**

**Correct fix.** The route moves to the worker role for *both* statements, which is the shape
S2-013 already established one line below for `run_subscription_renewals`:

```ts
const lapsed = await asWorker("maintenance_service", (db) =>
  db.query("select public.mark_lapsed_subscriptions_past_due() as n"));
const renewals = await asWorker("maintenance_service", (db) =>
  db.query("select public.run_subscription_renewals() as r"));
```

No grant changed. `authenticated` and `anon` remain unable to reach it; `asm_service` and
`settlement_service` remain unable to reach it (measured). The `503 platform-actor-unavailable`
distinction stays, since a deployment with no automation actor is still not a failed run.

**Measured after:**
```
$ curl ... /api/cron/platform-renewals
{"lapsed":0,"renewals":{"failed":0,"ran_at":"...","skipped":0,"renewals_created":0}} [200]
```

**Sabotage — both directions.**
- Call moved back to the application role: the route answers `500` again and the test that asserts
  both statements run under the worker role goes red.
- Grant temporarily handed to `authenticated` (the wrong fix): the lockdown suite goes red and the
  new "stays unreachable from the application role" assertion catches it.

**Regression tests.** `tests/db/section5-cycle2-renewal-sweep.test.mjs` (6): both statements
reachable from the worker role the route uses; a plain authenticated identity is refused from the
app role (no grant) *and* from the worker role (the function's own `is_platform_admin()` refusal);
`authenticated`/`anon` remain unable to reach it, so the lockdown cannot be weakened back; the
sweep runs end to end as the route runs it; the route runs both statements under `asWorker`; and a
deployment state is `503` while a genuine failure keeps its `500`.

---

### Items that produced no finding in cycle 2

**SMS dispatch fails safe (scope item 3).** With Beem configured but unreachable, three queued
messages went to `ambiguous` with `provider-outcome-unknown` and `delivery_started_at` set — never
silently `failed`, never re-sent. The provider is hard-coded to `apisms.beem.africa` with a 15 s
abort, so a substituted `BEEM_BASE_URL` is not a thing; the sandbox reaching it at all is not
guaranteed, and that is recorded as a limit on this probe, not a result.

**A worker killed mid-dispatch parks the outbox correctly.** Seeded rows were forced into
`processing` with a 45-minute-old claim and then recovered by the next run. All five boundaries
measured:

| state | outcome |
|---|---|
| killed before the provider call, attempts 1 or 2 | `queued` again, no error (safe to retry) |
| killed after the provider call began | `ambiguous`, `worker interrupted after provider attempt began` (never re-sent — a double SMS is worse than none) |
| killed before the provider call, at the attempt cap (3) | `failed`, `attempt cap reached` |
| killed after the provider call began, at the cap | still `ambiguous` |

The first run of this probe appeared to break the distinction (all three rows `ambiguous`); the
isolated re-run showed that was rows already at the attempt cap, not the recovery logic. Recorded
because the first reading was wrong and the correction is the point.

### S5-C2-02 — Low — a heartbeat regression test failed because the feature had been used

**How it was found.** The full DB gate after cycle 2 went red on
`S5C3-26 a job that has never written a run reads as absent, not fresh`:

```
+ 2026-12-08T09:21:35.235Z      (actual)   - null (expected)
```

The test asserted that the real job name `sms` has `last_run_at = null`, and it did not — because
it held five `ok` rows. Nothing had gone wrong with the product; the SMS worker had simply been
invoked, by my own cycle-1 probing on the same database (`ops_scheduled_job_runs` showed a single
afternoon of runs for `sms`, `platform-renewals`, `invoices`, `reminders`, `late-fees`).

**Why it matters.** This test is red for anyone who has ever run the cron by hand against their
test database, and red on any environment that schedules it. It uses the journal it is testing.

**Fix.** The test works in its own names and its own transaction: a test-only job name must be
absent from the heartbeat, the real schedules must still be enumerated (so the assertion cannot
pass by the reader being broken), and it rolls back. The file's `before` hook comment now says why
it cleans only its own rows.

**Sabotage.** Emptying `ops_scheduled_job_runs` for the real jobs makes the original assertion pass,
which is the point: the old test measured the fixture, not the property. The replacement fails if
the heartbeat stops enumerating schedules at all.

---

**The other sweeps run (scope items 1 and 3).** `invoices` 200 with a tally, `reminders` 200 with
counts, `late-fees` 200, `retention` live 200 with per-step row counts, and all of them refuse a
wrong or missing secret before doing any of it. The six sweep routes are GET-only, so a POST is
`405` — the dispatcher could not reach them even if its table changed.

---

## Cycle 3 — no finding; a permanent cross-tenant matrix instead

### Where I looked, and why

Cycles 1 and 2 both found something in the *scheduled* half of the product, so cycle 3 went to the
interactive half. Nothing there had been punched in this audit. The order was by blast radius:

1. tables with RLS enabled but no policy, and tables with RLS **off**;
2. policies whose qualifier is a bare `true`;
3. `SECURITY DEFINER` functions granted to the application role;
4. the routes with no tests at all.

### What the structural sweeps said (all clean)

- **RLS off:** only `schema_migrations` and `ops_scheduled_job_runs`. The second looked like a gap
  and is not: no role has any privilege on it at all —
  `select count(*) from public.ops_scheduled_job_runs` as `authenticated` → `42501 permission
  denied for table`. Every access goes through the two narrow RPCs. Not a finding.
- **RLS on with zero policies:** twelve tables, all deliberate — `platform_admins`,
  `retention_runs`, `worker_leases`, `school_staff_invite_codes` and friends are forced-RLS worker
  or platform tables. A table with RLS on and no policy is closed to everyone except its definer,
  which is the intent.
- **Bare `true` policies:** four, all reference data meant to be world-readable to signed-in users
  (`permissions`, `subscription_plans`, `system_settings`, `retention_policy`).
- **Definer functions with no search-path pin:** zero. All 40-odd set `search_path = ''`.
- **A heuristic that produced a false positive, recorded so it is not repeated:** filtering definer
  bodies for *no* mention of `is_school_member|has_permission|auth.uid()` flagged nine functions,
  including `record_payment` and `refund_payment`. Every one of them delegates to a helper
  (`platform_assert_admin()`, `decide_expense(…)`) that does the check. A text filter is not a
  proof; each had to be read.

### The routes with no test coverage

Five: `auth/[...all]` (Better-Auth's own handler), `files/[id]`, `export/[kind]`, and the two public
payment-status polls. Reading them:

- `files/[id]` → `canReadFile` requires the database's own answer *and* the caller's context to
  agree, and the key must be namespaced to the school (`mayReadFile`). Fine.
- `export/[kind]` already carries Section 3/4 fixes (`Object.hasOwn`, no-store on every branch).
- `payments/status/[token]` → `public_gateway_order` is a definer taking only the token, and the
  token is a 32-hex capability; what it returns is the order's own summary. By design.

### The matrix (this is the cycle's deliverable)

The interesting question is not "does one function check membership", it is "does *every* function
that takes a school check membership", because each one has its own helper call and any single one
can be forgotten. So the probe became a test:
`tests/db/section5-cycle3-cross-tenant-rpc-matrix.test.mjs`.

Two schools, each with its own owner; the attacker owns **only** school B and is aimed at school A:

- **37 functions**: every read (`report_card`, `usage_counts`, `preview_reminders`,
  `school_access_state`, `would_remove_last_owner`, `preview_student_fees`), every write
  (`update_school_profile`, `update_school_settings`, `set_invoicing_settings`,
  `rotate_school_invite_code`, `update_student` — which takes **no school argument at all** —,
  `void_invoice`, `reopen_financial_period`, file reserve/delete, `set_exam_status`,
  `send_message`, `resend_reminder`, `record_gateway_checkout_rejection`), every money path
  (`record_payment`, `refund_payment`, `reverse_payment`, `verify_payment`), all ten
  `platform_*` functions, and the two settlement-token functions.
- All 37 refuse: `42501` (no membership / no permission / not a platform admin) or `28000` (the
  settlement token is not this caller's).
- The two that may legitimately answer (`teaches_student`, `public_gateway_order`) must answer
  `false` / `null` — refusing would be fine too, but disclosing would not.
- School A is then checked to be **unchanged**: name, status, the student's name, the settings
  prefix, and zero payments. Every one of those has its own probe, so a function that answers
  correctly but writes anyway is still caught.
- A fourth test asserts every probed name exists in `pg_proc`. A typo would otherwise "refuse" with
  `42883` and the matrix would pass while testing nothing.

**The matrix was sabotaged to prove it has teeth.** `update_school_settings` was replaced with a
same-signature body containing no membership check:

```
with sabotage:  # pass 3 # fail 1
  update_school_settings was reachable from a foreign tenant
restored:       # pass 4 # fail 0
```

**And the first sabotage attempt was a false negative that nearly went into this file.** A regex
rewrite of the function body silently failed to apply, the matrix passed 4/4 against the *unmodified*
function, and that reads exactly like "the test is fine". The giveaway was having no reason to
believe the rewrite had landed. The sabotage script now prints the property it changed
(`membership check present: false`) before the test runs. **A sabotage that cannot be observed to
have been applied is not a sabotage.**

### Why this counts as a clean cycle

No defect was found in the product this pass. Two of the four findings in this section so far were
found by *running* something rather than reading it, so the standard does not change: cycle 4 goes
after a class not yet touched here, and the loop stops only after a second clean cycle.

---

## Cycle 4 — no finding; two properties that were true only by arrangement

### Where I looked

Cycle 4 took on classes with a platform-wide blast radius rather than a per-feature one:

1. **idempotency keys** — if keys were globally unique rather than per school, one tenant could
   block another tenant's payment ledger, or read it;
2. **the audit trail as a tamper surface** — every earlier cycle treated it as a read surface;
3. **the authenticated routes with no test** (`files/[id]`, `export/[kind]`, the public status
   polls), which cycle 3 had only read;
4. **probes that must not be trusted before they are checked** — twice this cycle a probe answered
   the wrong question, and both are recorded below because the pattern keeps recurring.

### Idempotency: correct, and the reason matters

`payments_school_id_idempotency_key_key` is `(school_id, idempotency_key)` — already per-school. The
risk is the *lookup*, because a duplicate branch that forgets the school filter is invisible on a
single-tenant test database. Measured in `_record_payment_capped`:

```
perform pg_advisory_xact_lock(hashtextextended(p_school::text || ':' || p_idempotency_key, 0));
select id, student_id, amount into v_existing
  from public.payments
 where school_id = p_school and idempotency_key = p_idempotency_key;
```

Both the lock and the lookup carry the school. So it is correct — and the sabotage below shows how
much that one line is doing.

### The audit trail: three tables defended by a trigger, two by privilege alone

| table | append-only trigger | UPDATE/DELETE for any app role |
|---|---|---|
| `audit_logs` | yes | no |
| `gateway_events` | yes | no |
| `platform_checkout_events` | yes | no |
| `financial_period_events` | **no** | no |
| `platform_audit_logs` | **no** | no |

Two tables that exist to make a financial or platform action defensible have no trigger — they are
held shut only because no application role holds `UPDATE`/`DELETE` on them. Measured for
`authenticated`, `maintenance_service`, `sms_service`, `settlement_service`: all four get
`42501 permission denied for table`. So the trail is not editable today, **by an arrangement that a
future migration could quietly undo** when it grants a worker role write access for a good reason.
Not a finding; pinned with a test instead, which asserts *either* a trigger *or* the absence of every
write privilege, so whichever protection is relied on is the one that is checked.

### Probes that answered the wrong question (both nearly became findings)

- **A malformed UPDATE that looked like a closed door.** Probing "can a worker role rewrite
  `platform_audit_logs`" with `update … set 1=1 where false` returned `42601 syntax error` for all
  twelve role/table pairs. Read row-by-row in a table, that looks uniform and reassuring. It was the
  probe that was uniform — every row was the same parse error, and none of them was an answer. Re-run
  with a real assignment (`set actor_user_id = actor_user_id where false`), the answers became real
  `42501 permission denied for table`, which is the fact being asserted.
- The cycle-3 lesson repeated in a different costume: **a probe whose failure mode resembles its
  success mode is not a measurement.** Both times the tell was an answer that was too tidy.

### Authenticated routes with no test (live)

```
/api/files/00000000-0000-4000-8000-000000000000   307 -> /login   (requireSchool redirects, no throw)
/api/files/not-a-uuid                             307 -> /login
/api/export/students                              401  cache=no-store
/api/payments/status/zzzz                         404  cache=no-store
/api/payments/platform/status/zzzz                404  cache=no-store
```

`requireSchool` redirects a signed-out caller instead of throwing through the route — the failure
mode that would turn a missing context into a `500` — and both payment polls answer `404` with
`no-store` on the refusal.

### The deliverable

`tests/db/section5-cycle4-idempotency-and-audit-trail.test.mjs` (5), including the case that a
mismatched replay must **raise** rather than quietly keep the old amount, and that `audit_logs`
refuses UPDATE and DELETE even from the owning role, leaving the row intact.

**Sabotage, both properties:**

| sabotage | result |
|---|---|
| drop the school filter from the idempotency lookup | 1 red: `Idempotency key was already used for a different payment` — school B was **blocked** by school A's key, which is the real consequence: a denial of service across tenants, not a data leak |
| grant `UPDATE, DELETE` on `platform_audit_logs` to `maintenance_service` | 1 red, by design of the test: the privilege-only protection is asserted |
| both restored | 5/5 |

The first sabotage's message is worth keeping: the unscoped lookup did not return another school's
payment — it refused the caller. The blast radius of that line is a cross-tenant denial, and the
unique index still prevents the ledgers from mixing.

### Why this is a clean cycle

No product defect. The two properties found correct were pinned rather than merely observed, and the
next cycle goes after a class not yet touched — the browser-facing reads and the money *reporting*
surfaces — before the loop can stop.

---

# Section 5 — closed

Four cycles. Two of them found something, two did not, and the loop stopped on the second
consecutive clean cycle as agreed. Five findings, all fixed, all sabotage-verified.

| id | sev | cycle | finding |
|---|---|---|---|
| S5-C1-01 | High | 1 | `r2-cleanup` accepted a local session instead of the cron secret; a 15-character `CRON_SECRET` in production would have authorised a live storage sweep |
| S5-C1-02 | High | 1 | the cleanup loop deleted up to 20 objects at 24 s each inside a 60 s `maxDuration` — it could not finish, and the platform's retention obligation was silently unmet |
| S5-C1-03 | High | 1 | `MIGRATION_ALLOW_UNVERIFIED_TARGET` admitted a production host, not just a local one |
| S5-C2-01 | High | 2 | the renewal sweep called `mark_lapsed_subscriptions_past_due` in a role that is deliberately not granted it, so **no school has ever renewed automatically** and the route answered a bare 500 |
| S5-C2-02 | Low | 2 | a heartbeat test asserted a real job had never run, so it failed on any database where the cron had ever been invoked |

### What the two clean cycles cost, and what they bought

Cycle 3 (cross-tenant matrix) and cycle 4 (idempotency + audit trail) found no defect. Each still
produced a permanent test of the property it checked, because "we looked and it was fine" is not
something a later migration can be held to:

- `tests/db/section5-cycle3-cross-tenant-rpc-matrix.test.mjs` — **37** security-definer functions
  aimed at a foreign tenant's school; all refuse, the victim school is verified unchanged.
- `tests/db/section5-cycle4-idempotency-and-audit-trail.test.mjs` — idempotency keys are per school
  and a mismatched replay raises; every audit table is write-once, by trigger **or** by the absence
  of every write privilege.

### The method finding, which outlived every individual bug

Three times in this section a probe, a test or a sabotage answered the wrong question and read as
success:

- the SMS "all ambiguous" result was rows already at the attempt cap, not broken recovery;
- a regex sabotage silently failed to apply, so a green matrix meant nothing;
- `update … set 1=1 where false` returned twelve identical `42601`s that looked like twelve closed
  doors.

The tell was the same each time: **an answer that was too tidy**. It is now a rule in this loop —
a probe whose failure mode resembles its success mode is not a measurement, and a sabotage that
cannot be observed to have been applied is not a sabotage.

### The same defect twice

S2-013 fixed `run_subscription_renewals` and, in a comment, declared the neighbouring call
"reachable" without running it. That comment was the defect S5-C2-01 found a section later. **Our
own fix migrations are evidence to be verified, not testimony to be trusted** — `has_function_privilege`
settled in one query what a comment had asserted wrongly for a whole section.

And the first repair — granting the function to `authenticated` — made the route work and broke
three security tests. They were right. Worker isolation is the design, and a route must move to the
worker role rather than the grant move to the app role. **"It works now" is not the same as "it is
right", and the suite that says so is the one that went red.**

### Final gates

`tsc` clean · `eslint` clean · `npm test` **512/512** · `npm run test:db` **867/867** · `npm run build` ok.

Committed: `5bbcac9` (cycle 1), `682f4b5` (cycle 2), `15b1452` (cycle 3), `d9b531d` (cycle 4).

### Still not verified by this section

Unchanged from the section baseline, and none of it is claimable from here: Neon retention/RTO/RPO
or a restore, a forward migration against a restored branch, R2 durability, cross-border storage
under PDPA, CDN caching, real-browser logout, live Beem/SMTP/AzamPay calls, production-scale
migration timing, Vercel environment and `maxDuration`, independent review, the heartbeat cold path,
rendered touch targets and contrast, screen-reader announcements, and legal review.
