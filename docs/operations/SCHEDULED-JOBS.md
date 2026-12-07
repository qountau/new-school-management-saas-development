# Scheduled jobs

What runs, how often, what happens when it fails, and how a *missing* run becomes visible.

Finding **C15-01** was a schedule that could not work: `vercel.json` used the legacy `crons`
array, which invokes a path with **GET**, while the two irreversible jobs only act on **POST**.
Both answered `200` with `dry_run: true` every night. Nothing failed, so nothing alerted. This
document is the contract that makes that class of failure detectable.

## The jobs

| Job | Path | Schedule (UTC) | Method | What it does | Evidence table |
|---|---|---|---|---|---|
| `sms` | `/api/cron/sms` | 02:45 daily | GET | Claims and sends queued SMS | `message_outbox` |
| `platform-sync` | `/api/cron/platform-sync` | 01:00 daily **+ every 5 min via GitHub Actions** | GET | Reconciles platform payment orders | `platform_orders` |
| `invoices` | `/api/cron/invoices` | 02:00 daily | GET | Creates recurring invoices | `auto_invoice_runs` |
| `reminders` | `/api/cron/reminders` | 02:30 daily | GET | Queues fee reminders | `message_outbox` |
| `platform-renewals` | `/api/cron/platform-renewals` | 03:00 daily | GET | Renews platform subscriptions | `platform_invoices` |
| `late-fees` | `/api/cron/late-fees` | 03:30 daily | GET | Applies late fees | `invoices` |
| `dispatch` | `/api/cron/dispatch` | 04:00 daily | GET → POSTs children | Runs `retention` then `r2-cleanup` **live** | `retention_runs`, `storage_cleanup_runs` |

`retention` and `r2-cleanup` are **not** in `vercel.json`. A legacy Cron Job cannot send a POST,
so scheduling them directly produced a permanent dry run. They are reached through `dispatch`,
which authenticates once and then POSTs `?dry_run=false` to each. Both keep their own
`CRON_SECRET` check and their own default-dry-run, so `dispatch` adds a caller; it removes no
guard.

## Two schedulers, on purpose

`platform-sync` runs from both Vercel and `.github/workflows/reconcile-payments.yml`. That is
safe because the work is claimed with `FOR UPDATE SKIP LOCKED` plus a `worker_leases` row:
overlapping runs cannot settle the same order twice. The GitHub workflow exists because it can
retry and it reports a failure as a check run.

**GitHub disables a `schedule` trigger automatically after 60 days of repository inactivity.**
If that happens the job keeps running from Vercel, so the reconciliation still happens — but the
five-minute cadence drops to daily and the failure reporting disappears. Reactivate it under
Actions → Reconcile platform payments → Enable workflow.

## Durations

`vercel.json` `crons` entries carry no per-job duration. Each route declares its own
`maxDuration` (`60` for the workers, `120` for `dispatch`, which awaits two of them); the
platform enforces the smaller of that and the plan limit. **The plan limit is not verified from
inside this repository** — confirm it in the Vercel project settings (NEEDS-OWNER).

## Alerts: what exists and what does not

Exists, measured:

- `logWorkerFailure(worker, error)` writes one structured line per failed worker execution with a
  bounded category (`database-contention`, `database-unavailable`, `timeout`, `internal-failure`)
  and a SQLSTATE only from an allowlist. No connection string, no SQL, no tenant data.
- Every worker answers `5xx` when it fails, so the scheduler records a failed invocation.
- `GET /api/cron/heartbeat` reports, per **scheduled** job, `last_run_at`, `last_status`,
  `age_hours` and `stale`. All eight Vercel schedules are covered: `invoices`, `retention`,
  `r2-cleanup` (read from their own run tables) and `sms`, `reminders`, `platform-sync`,
  `platform-renewals`, `late-fees` (read from `ops_scheduled_job_runs`, added by S5-11). `dispatch`
  is a meta-job and has no entry of its own — it is covered through `retention` and `r2-cleanup`,
  which it triggers. Before S5-11 only three of the eight were reported, so a dead SMS dispatcher,
  reminder sweep, reconciliation, renewal sweep or late-fee charge produced `status: "ok"`. It is unauthenticated by design: a monitor must not hold `CRON_SECRET` to ask when the
  purge last ran. It reads through `ops_job_heartbeat()`, a `SECURITY DEFINER` reader granted to
  `service_role` alone — `authenticated`, `anon` and `maintenance_service` cannot execute it.
- A job that has **never** run reads `last_run_at: null` and `stale: true`. Silence is not
  reported as freshness.
- Each instrumented job wraps its work in `recordJobRun(job, fn)`, which writes the run on its own
  pooled connection — deliberately *outside* the job's transaction, so a failed job's failure
  record is not rolled back with the work it was recording. The row is written as `running` before
  the work starts and finished after, so a crash mid-run shows up as `running` rather than as
  nothing. A failure to write the record is logged and swallowed: a liveness log that can abort
  the purge is worse than no log. Rows older than 30 days are pruned on each start.
- `ops_scheduled_job_runs` holds a job name, two timestamps, a status and a bounded note. It has no
  tenant column and a test refuses one: a liveness table is not a per-school ledger.

Does **not** exist, and is an owner action (**NEEDS-OWNER**):

- Nothing polls `/api/cron/heartbeat` and pages anyone. The endpoint is the evidence; the monitor
  is not deployed. Recommended: an external uptime check every 15 minutes on
  `GET /api/cron/heartbeat`, alert when `status != "ok"`, plus an alert when the endpoint itself
  stops answering (which would also catch a suspended deployment).
- The application cannot detect that its own scheduler stopped. Only an outside observer can.

## Staleness thresholds

| Job | Interval | Grace | Stale after |
|---|---|---|---|
| `retention` | 24 h | 6 h | 30 h |
| `r2-cleanup` | 24 h | 6 h | 30 h |
| `invoices` | 24 h | 6 h | 30 h |

The thresholds live in `src/app/api/cron/heartbeat/route.ts` next to the code that reports them,
so a change to the schedule and a change to the threshold are the same review.

## Manual invocation

```bash
# Reporting only — a GET never deletes, whatever the query string says.
curl -s -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/cron/retention?dry_run=false"

# The live purge. POST + dry_run=false. There is no GET equivalent, by design.
curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/cron/retention?dry_run=false"

# Both destructive jobs through the dispatcher (what the schedule calls).
curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/cron/dispatch"
```

Never invoke a live purge against Production to "check that it works". Use the dry run: it
reports the same counts and writes no deletions.
