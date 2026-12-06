/**
 * Section 5, cycle 1 — finding C15-04 (Medium): a job that stops running is invisible.
 *
 * Every worker in this app is well behaved when it FAILS: `logWorkerFailure` writes a bounded
 * category (database-contention / database-unavailable / timeout / internal-failure) and the
 * route answers 5xx, which the scheduler logs. What none of it covers is a job that never runs
 * at all, or exits 0 having done nothing. That is the failure this section exists to make
 * visible, and it was measurably invisible:
 *
 *   - `vercel.json`'s GET-only schedule made two jobs no-ops that answered 200 every night
 *     (C15-01). Nothing turned amber; the discovery for this finding came from reading the
 *     schedule, not from an alert.
 *   - `platform-sync` is additionally driven by `.github/workflows/reconcile-payments.yml`, and a
 *     GitHub `schedule` trigger is disabled automatically on a repository with 60 days of
 *     inactivity. The workflow would then simply stop, silently.
 *   - `vercel.json` has no `maxDuration` for any scheduled path, so the value each job actually
 *     gets is whatever the plan default is — an assumption, not a measurement.
 *
 * The app cannot report "I did not run": a dead scheduler has nothing to report with, and a
 * health endpoint that answers requests cannot see its own absence. What it CAN do is leave
 * evidence that a separate monitor reads. `retention_runs`, `storage_cleanup_runs` and
 * `auto_invoice_runs` already record every run; two gaps are fixable in this repository:
 *
 *   1. the last-run evidence must be readable WITHOUT authenticating as the worker (a monitor
 *      that needs CRON_SECRET to ask "when did the purge last run?" is a monitor that has to
 *      hold the purge capability), and reading it must never be able to cause work;
 *   2. the expectation — which jobs, how often, how stale is too stale — must be recorded next to
 *      the schedule, so the monitor's threshold is not folklore.
 *
 * Both are asserted here. The monitor itself is an owner action and is recorded as NEEDS-OWNER.
 */
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { test } from "node:test";

const heartbeatPath = "src/app/api/cron/heartbeat/route.ts";
const latestPath = "src/lib/ops/latest-runs.ts";
const ledgerPath = "docs/operations/SCHEDULED-JOBS.md";

/** The route minus its comments: assertions must judge code, not the prose that explains it. */
const code = (p) =>
  readFileSync(p, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

test("C15-25 a public heartbeat reports the last run of every scheduled job", () => {
  assert.ok(existsSync(heartbeatPath), "no heartbeat route exists, so silence has no observer");
  const src = code(heartbeatPath);
  // It must be readable by a monitor without the worker's capability.
  assert.ok(!/CRON_SECRET/.test(src),
    "the heartbeat must not require CRON_SECRET: a monitor should not hold the purge capability");
  // ...and therefore it must be strictly read-only.
  // The read-only guarantee lives in the reader, not in this route: a single SELECT against a
  // STABLE SECURITY DEFINER function. What the route must not do is write or hold a transaction.
  const reader = code("src/lib/ops/latest-runs.ts");
  // The reader must not take transaction control (it learned that the hard way: `commit` inside a
  // caller's transaction ends the CALLER's transaction — see C15-35), and must not write.
  assert.ok(!/\bbegin\b|\bcommit\b|\brollback\b/i.test(reader),
    "the reader takes transaction control, which can end a caller's transaction");
  assert.ok(!/\b(insert|update|delete)\b/i.test(reader), "the reader can write");
  assert.match(reader, /ops_job_heartbeat/);
  assert.ok(!/delete\s+from|update\s+\w+\s+set|insert\s+into/i.test(src),
    "the heartbeat can write");
});

test("C15-26 the heartbeat discloses no tenant data, host, role or secret", () => {
  const src = code(heartbeatPath);
  // Word boundaries matter: "report" contains "port", and a naive pattern failed on it.
  const leaked = /\b(student|guardian|invoice|phone|email|password|secret|host|port|username)\b/i;
  const body = src.slice(src.indexOf("export async function"));
  assert.ok(!leaked.test(body),
    "the heartbeat response could carry tenant data or configuration detail");
  // Job name, last-run timestamp, age and status are the whole contract.
  assert.match(src, /last_run_at|lastRunAt/);
  assert.match(src, /stale/i, "the heartbeat does not say whether a job is overdue");
});

test("C15-27 a job that has never run is distinguishable from one that is current", () => {
  assert.ok(existsSync(latestPath), "no shared last-run reader exists");
  const src = readFileSync(latestPath, "utf8");
  assert.match(src, /\bnull\b/, "a job with no runs must read as null, not as epoch or now");
  // The staleness threshold has to come from data, not from a literal buried in a route.
  assert.match(src, /max_age|maxAge|staleAfter|interval/i);
});

test("C15-28 every scheduled job declares its expected cadence", () => {
  assert.ok(existsSync(ledgerPath), "no documented schedule, so no threshold can be set");
  const doc = readFileSync(ledgerPath, "utf8");
  for (const job of [
    "sms",
    "platform-sync",
    "invoices",
    "reminders",
    "platform-renewals",
    "late-fees",
    "dispatch",
  ]) {
    assert.match(doc, new RegExp(job), `the schedule document does not mention ${job}`);
  }
  // Both schedulers, including the one that GitHub disables after inactivity.
  assert.match(doc, /GitHub Actions/i, "the second scheduler and its disablement are not documented");
  assert.match(doc, /60 days|disable/i, "the GitHub scheduled-workflow disablement is not documented");
});

test("C15-29 the scheduled paths that declare a duration declare it in vercel.json or the route", () => {
  // Vercel's `crons` entries inherit the plan default; a job that legitimately needs longer
  // must say so where the platform reads it, not only in the route's export.
  const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
  const dispatch = vercel.crons.find((c) => c.path === "/api/cron/dispatch");
  assert.ok(dispatch, "the dispatch job is not scheduled");
  const route = readFileSync("src/app/api/cron/dispatch/route.ts", "utf8");
  const max = Number(route.match(/maxDuration\s*=\s*(\d+)/)[1]);
  // It awaits up to two 90s-bounded children; a 60s cap would kill the second purge.
  assert.ok(max >= 120, `dispatcher maxDuration is ${max}s but it can await two jobs`);
});

test("C15-30 the reader is a dedicated definer function, not a blanket table grant", () => {
  // MEASURED: maintenance_service cannot SELECT retention_runs at all (42501) — the workers write
  // through SECURITY DEFINER functions. Granting maintenance_service SELECT on the run tables
  // would widen the purge role's surface; the heartbeat therefore needs its own reader.
  const dir = "db/migrations";
  const files = readdirSync(dir).filter((f) => f.startsWith("20261203") || f.startsWith("20261204"));
  const found = files.filter((f) =>
    /ops_job_heartbeat/i.test(readFileSync(`${dir}/${f}`, "utf8")),
  );
  assert.ok(found.length > 0, "no migration defines an ops_job_heartbeat reader");
});
