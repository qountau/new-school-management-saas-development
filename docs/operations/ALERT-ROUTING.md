# Alert routing and failure-mode matrix

This is the single place that answers "if this breaks, who finds out, and how". It exists because
the answer was previously spread across `SCHEDULED-JOBS.md`, `BACKUP-AND-RESTORE.md` and the
reconciliation notes, which meant nobody could see the gaps in one view.

Column meanings:

- **Signal**: the observable that exists *today* in this repository. A blank is a real absence, not
  an oversight in the table.
- **Destination**: where that signal goes. `log` means the application log only — visible to
  whoever is reading, with nothing that pushes it. `NEEDS-OWNER` means no destination is configured
  in this repository and one must be chosen in the platform.
- **Measured**: the test or probe that proves the signal is produced.

## Per-job matrix

| Job | Failure mode | Expected | Signal today | Destination | Measured |
|---|---|---|---|---|---|
| `/api/cron/sms` | provider 5xx / timeout | message marked `ambiguous`, not failed; not retried as success | `[sms] dispatch failed` + `ops_scheduled_job_runs` row | log + heartbeat | `section5-cycle2-sms-outcomes.test.mjs` (S5C2-18..24) |
| `/api/cron/sms` | Beem rejects (4xx) | marked `rejected`; message not retried | `[sms] dispatch failed` | log | same |
| `/api/cron/sms` | DB write of the outcome fails | provider outcome preserved in the error, not lost | `[sms] result reporting failed` with `database-report-failed` | log | S5C2-23 |
| `/api/cron/sms` | job never runs | heartbeat `stale` | `ops_scheduled_job_runs` | heartbeat | `section5-cycle3-heartbeat-coverage.test.mjs`, `section5-cycle3-job-runs.test.mjs` |
| `/api/cron/reminders` | DB contention | 5xx, nothing sent twice | `logWorkerFailure("reminders")` | log | `section5-cycle1-*` |
| `/api/cron/reminders` | job never runs | heartbeat `stale` | run log | heartbeat | cycle 3 |
| `/api/cron/reminders` | failed for SOME schools | **207**, counts in the body, run recorded `failed` | `worker-partial-failure` | log + heartbeat | `section5-cycle7-partial-sweep-classes.test.mjs` (S5-16) |
| `/api/cron/late-fees` | RPC failure | 5xx, no partial charge | `logWorkerFailure("late-fees")` | log | cycle 3 |
| `/api/cron/late-fees` | failed for SOME schools | **207**, counts in the body, run recorded `failed` | `worker-partial-failure` + `ops_scheduled_job_runs` | log + heartbeat | `section5-cycle6-partial-sweep*.test.mjs` (S5-15) |
| `/api/cron/late-fees` | job never runs | heartbeat `stale` | run log | heartbeat | cycle 3 |
| `/api/cron/platform-sync` | AzamPay timeout on status query | order stays claimed, lease expires, retried next run; classified as pending/uncertain | `[platform-reconcile] order failed` with `category` | log | `section5-cycle2-azampay-failure-modes.test.mjs` |
| `/api/cron/platform-sync` | token cleanup fails | logged; reconciliation proceeds | `logWorkerFailure("platform-sync-cleanup")` | log | source (S2-024) |
| `/api/cron/platform-sync` | job never runs | heartbeat `stale` | run log | heartbeat | cycle 3 |
| `/api/cron/platform-renewals` | job never runs | heartbeat `stale`; or **503** `platform-actor-unavailable` on every run | run log | heartbeat | cycle 3; S5-C2-01 |
| `/api/cron/invoices` | job never runs | heartbeat `stale` | `auto_invoice_runs` | heartbeat | cycle 1 |
| `/api/cron/invoices` | failed to bill SOME schools | **207**, counts in the body | `worker-partial-failure` + `auto_invoice_runs.status='failed'` | log + heartbeat | S5-16. NOTE the disagreement S5-16 closed: the RPC already wrote `failed` to `auto_invoice_runs` while the route answered 200 |
| `/api/cron/retention` | purge fails | 5xx; lease released; retried | `retention_runs.status` | heartbeat | cycle 1 |
| `/api/cron/r2-cleanup` | R2 timeout | 5xx after bounded retries; nothing deleted | `storage_cleanup_runs.status` | heartbeat | cycle 1; R2 numbers in `SECTION-5-OPERATIONS.md` |
| `/api/cron/dispatch` | child job fails | 502, never 200 | `[cron-dispatch]` failed job list | scheduler records failure | `section5-cycle1-dispatch-behaviour.test.mjs` (S5C1, measured 502) |
| any schedule | scheduler stopped calling it | heartbeat `stale` for that job | `ops_job_heartbeat()` | **no poller — NEEDS-OWNER** | cycle 1 + 3 |
| any schedule | `CRON_SECRET` unset or under 32 chars | 503 on every route; nothing runs | `cron-secret-missing` / `cron-secret-weak` | log | `section5-cycle5-cron-secret-strength.test.mjs` |
| any schedule | wrong credential presented | 401; nothing runs | `cron-unauthorized` | log | same, plus the behaviour suite |

## Application-surface matrix

| Failure | Expected | Signal | Destination | Measured |
|---|---|---|---|---|
| Payment provider outage during checkout | 502/504 to the payer with a stable code; order stays pending | `category: provider-error` | log | S5-10 tests; cycle 1 scenario 4 |
| Provider rejects a checkout | fixed message; provider text logged only | `category: provider-rejected` | log | S5C3-9..15 |
| Mail outage during password reset | neutral message to everyone; failure logged | `[auth] password-reset delivery failed` | log | S5C4-1..4 |
| Mail outage during owner activation | ambiguous outcome surfaced to the PLATFORM admin only (not a tenant), with the recorded failure | `[platform] activation` + `platform_report_owner_activation` | log + platform UI | `src/app/platform/actions.ts:148` |
| Provider accepted SMS, outcome write failed | send not repeated; outcome preserved | `database-report-failed` | log | S5C2-23 |
| Unmatched / late payment | visible to finance for a decision | `record_unmatched_payment` row | finance UI | `docs/operations/payment-reconciliation.md` |
| Health check cannot reach a dependency | 503 with a category, never a host or role | `checkAuthDatabaseReadiness` code | monitor | `tests/auth/health-route.test.mjs` |
| Migration failed | aborts with the file name; nothing committed | `Migration <file> failed` | deploy log | `section5-cycle4-migration-failure.test.mjs` |

## What has no destination, and is therefore NEEDS-OWNER

1. **Nothing polls `/api/cron/heartbeat`.** The endpoint is the evidence; the poller does not exist.
   Recommended: an external uptime check every 15 minutes on `GET /api/cron/heartbeat`, alert when
   `status != "ok"` **and** when the endpoint stops answering (which also catches a suspended
   deployment). Threshold: two consecutive non-`ok` responses.
2. **No log-shipping sink is configured.** Every signal above is a structured line written to the
   platform's log. Whether those lines are retained, searchable, or trigger anything is a platform
   setting this repository does not control.
3. **No error-tracking integration.** Exceptions are logged, not grouped. A pattern of rising
   failures — the thing a "repeated retry" alert is for — is only visible by reading the log.
4. **No backup-failure signal exists at all.** See `BACKUP-AND-RESTORE.md`: retention and drill
   cadence are Neon/provider properties, and nothing in this system would notice a stopped backup.

## Bounded categories (what may appear in a line)

The categories the code actually emits, kept in step with the source by
`tests/unit/section5-cycle4-log-hygiene.test.mjs` (S5C4-13 — a category added in code but not here
fails the gate):

| Category | Emitted by | Means |
|---|---|---|
| `database-contention` | `logWorkerFailure` | deadlock / serialisation / lock-not-available (40001, 40P01, 55P03) |
| `database-unavailable` | `logWorkerFailure` | an allowlisted connection or shutdown SQLSTATE |
| `timeout` | `logWorkerFailure` | an aborted request |
| `internal-failure` | `logWorkerFailure` | anything else; deliberately uninformative |
| `database-report-failed` | `src/lib/sms/dispatch.ts` | the provider outcome could not be persisted |
| `provider-rejected` | checkout route | the provider refused the request (4xx, not 408/429) |
| `provider-unsuccessful` | checkout route | a 2xx whose body reports `success: false` |
| `provider-error` | checkout route | transport/parse failure reaching the provider |
| `provider-send-failed` | `src/lib/sms/dispatch.ts` | a transactional SMS send threw |
| `cron-secret-missing` | `src/lib/cron/auth.ts` | `CRON_SECRET` is unset: the deployment is misconfigured (503) |
| `cron-secret-weak` | `src/lib/cron/auth.ts` | `CRON_SECRET` is shorter than 32 characters (503) |
| `cron-unauthorized` | `src/lib/cron/auth.ts` | the bearer credential does not match (401) |
| `worker-partial-failure` | late-fees route | the sweep ran but failed for some schools (207) |
| `platform-actor-unavailable` | platform-renewals route | the deployment has no platform automation actor, or the sweep's statements are not reachable from the roles the route uses (503). S5-C2-01: this used to be a bare 500, indistinguishable from a failed run, which is how a sweep that could never start stayed invisible |

Stored (not logged) outcome vocabulary, in `platform_order_events` and the settlement tables:
`provider-transport-uncertain`, `provider-outcome-unknown`, `provider-unreachable`,
`owner_activation_pending`. These are database values an operator queries; they are not log
categories.

## Alert destination — configured (owner, 2026-12-08)

The heartbeat now has a watcher outside this system. The owner configured an external uptime
monitor to call `/api/cron/heartbeat` every 5 minutes and to alert by SMS and email when the
endpoint fails **or** when it answers `stale: true`.

This closes the gap that cycle 1 recorded as NEEDS-OWNER. Two properties make it work, and both are
deliberate:

- the endpoint is **unauthenticated**, so the monitor does not have to hold `CRON_SECRET` — the
  credential that starts an irreversible purge — to ask whether the purge has run;
- a stale run answers **200 with `stale: true`**, not an error status, so the monitor must inspect
  the body. A poller that only checks the HTTP status will not fire. That is recorded here because
  it is the one configuration a new owner is likely to get wrong.

What remains unowned: the monitor's own availability, and who reads the alert when it fires.

SQLSTATE only from an allowlist.

Never logged: connection strings, SQL text, tokens, session cookies, child or guardian names, phone
numbers, email addresses, raw provider bodies. The one place a provider's words are kept is
`AzamPayError.providerMessage`, bounded to 200 characters and scrubbed of digit runs and UUIDs
(finding S5-10).
