/**
 * Section 5, cycle 3 — finding S5-11 (Medium): five of the eight scheduled jobs leave no
 * queryable evidence that they ran.
 *
 * MEASURED against vercel.json, the heartbeat route and the run tables:
 *
 *   scheduled path              liveness signal
 *   --------------------------  -------------------------------------------
 *   /api/cron/invoices          auto_invoice_runs            covered
 *   /api/cron/dispatch          (runs retention + r2-cleanup) covered
 *   /api/cron/retention         retention_runs               covered
 *   /api/cron/r2-cleanup        storage_cleanup_runs         covered
 *   /api/cron/sms               reminder_log rows only       NOT INSTRUMENTED
 *   /api/cron/platform-sync     none                         NOT INSTRUMENTED
 *   /api/cron/reminders         reminder_log rows only       NOT INSTRUMENTED
 *   /api/cron/platform-renewals none                         NOT INSTRUMENTED
 *   /api/cron/late-fees         none                         NOT INSTRUMENTED
 *
 * `JOBS` in the heartbeat route lists three names, so `status: "ok"` is returned while the SMS
 * dispatcher, the reminder sweep, the platform reconciliation, the renewal sweep and the late-fee
 * charge have not run for a week. Cycle 1 fixed exactly this for the retention purge (S5-04: "job
 * that stops running was invisible") and the fix stopped at the three tables that already existed.
 *
 * Why this is a finding and not a nice-to-have: three of the uncovered jobs move money or send
 * messages. A silent stop in `late-fees` is unbilled revenue; a silent stop in `reminders` is a
 * school that never tells a parent about a due date; a silent stop in `platform-sync` is a paid
 * subscription whose order sits unreconciled. Every one of those fails WITHOUT an error to alert
 * on, which is the only failure mode a log line cannot catch.
 *
 * The fix below adds one small run-log table and points the reader at it. The honest limit is
 * stated rather than glossed: this makes a stopped job VISIBLE. Nothing yet pages anyone
 * (NEEDS-OWNER: no monitor is deployed), and adding the writes is not the same as proving the
 * scheduler is calling them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const route = readFileSync("src/app/api/cron/heartbeat/route.ts", "utf8");
const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));

/** Every path Vercel will call, normalized to a job name. */
const scheduled = vercel.crons.map((c) => c.path.replace("/api/cron/", ""));

/** Migration text with comments removed: a comment mentioning a column is not a column. */
const sqlOnly = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");

test("S5C3-16 every scheduled job appears in the heartbeat's expectation table", () => {
  const declared = new Set(
    [...route.matchAll(/^\s{2}"?([a-z0-9-]+)"?:\s*\{\s*interval_hours/gm)].map((m) => m[1]),
  );
  assert.ok(declared.size > 0, "no expectations found; this scan is broken");

  // `dispatch` is a meta-job with no run evidence of its own; S5C3-17 checks the jobs it drives.
  const missing = scheduled.filter((job) => job !== "dispatch" && !declared.has(job));
  assert.deepEqual(missing, [],
    `these jobs run on a schedule but no one would notice if they stopped: ${missing.join(", ")}`);
});

test("S5C3-17 dispatch is covered through the jobs it dispatches", () => {
  // `dispatch` is a meta-job: it has no run table of its own, and reporting it separately would
  // double-count. What must be true is that the jobs it triggers are covered.
  assert.ok(scheduled.includes("dispatch"));
  for (const child of ["retention", "r2-cleanup"]) {
    assert.match(route, new RegExp(`${child}[\\s\\S]{0,40}interval_hours`),
      `dispatch child "${child}" has no expectation`);
  }
});

test("S5C3-18 the run log is a single table, not five ad-hoc columns", () => {
  // Five bespoke run tables is how this gap happened. One table with a job name means a new job
  // cannot be added without appearing in the same reader.
  const migration = sqlOnly("db/migrations/20261205000001_ops_scheduled_job_runs.sql");
  assert.match(migration, /create table[\s\S]{0,120}job_runs/i);
  assert.match(migration, /job\s+text\s+not null/i, "the job name is not a required column");
  assert.match(migration, /started_at|completed_at/);
  // The reader must return the same three columns the route already consumes.
  for (const col of ["job", "last_run_at", "last_status"]) {
    assert.match(migration, new RegExp(col), `the reader no longer returns ${col}`);
  }
});

test("S5C3-19 the run log cannot be used to store tenant or recipient data", () => {
  const migration = sqlOnly("db/migrations/20261205000001_ops_scheduled_job_runs.sql");
  // A run log is the most tempting place to put "which school failed". It must not be.
  // Scope the scan to the table definition: the surrounding functions and comments legitimately
  // use these words while saying they are NOT stored.
  const body = migration.slice(
    migration.search(/create table[\s\S]{0,120}?job_runs/),
    migration.search(/comment on table/),
  );
  assert.ok(body.length > 100, "could not isolate the table definition; this scan is broken");
  for (const forbidden of ["school_id", "student_id", "guardian_id", "phone", "email", "recipient"]) {
    assert.ok(!new RegExp(`\\b${forbidden}\\b`).test(body),
      `the run log has a ${forbidden} column: a liveness table must not become a tenant ledger`);
  }
  // Its own writes are owner-only, like the other run tables.
  assert.match(migration, /revoke all on[\s\S]{0,120}from public/i);
});

test("S5C3-20 the reader stays definer-scoped and executable by service_role alone", () => {
  const migration = readFileSync(
    "db/migrations/20261205000001_ops_scheduled_job_runs.sql",
    "utf8",
  );
  assert.match(migration, /security definer/i);
  assert.match(migration, /grant execute on function[\s\S]{0,120}to service_role/i);
  assert.match(migration, /revoke all on function[\s\S]{0,140}from public, anon, authenticated/i);
});

test("S5C3-21 the documentation stops claiming coverage it does not have", () => {
  const doc = readFileSync("docs/operations/SCHEDULED-JOBS.md", "utf8");
  // Whatever the state, the document must name the jobs it reports on and say what pages nobody.
  for (const job of ["late-fees", "platform-sync", "reminders", "sms"]) {
    assert.match(doc, new RegExp(job), `the schedule document does not mention ${job}`);
  }
  assert.match(doc, /NEEDS-OWNER|not deployed/i,
    "the document does not disclose that no monitor is deployed");
});

test("S5C3-22 every uninstrumented job now reports through the shared wrapper", () => {
  // The table and reader alone change nothing: a job that never calls them is as invisible as
  // before. Each of the five routes must go through recordJobRun.
  const routes = {
    sms: "src/app/api/cron/sms/route.ts",
    "late-fees": "src/app/api/cron/late-fees/route.ts",
    reminders: "src/app/api/cron/reminders/route.ts",
    "platform-sync": "src/app/api/cron/platform-sync/route.ts",
    "platform-renewals": "src/app/api/cron/platform-renewals/route.ts",
  };
  for (const [job, path] of Object.entries(routes)) {
    const src = readFileSync(path, "utf8");
    assert.match(src, new RegExp(`recordJobRun\\(\\s*"${job}"`),
      `${job} does not record its run, so it can still die silently`);
  }
});

test("S5C3-23 the run record is written outside the job's own transaction", () => {
  // If the record shared the worker's transaction, a failed job would roll its own failure
  // record back and the heartbeat would show nothing — the exact blindness being fixed.
  const wrapper = readFileSync("src/lib/ops/job-run.ts", "utf8");
  const body = wrapper.slice(wrapper.indexOf("export async function recordJobRun"));
  // Its own connection, taken from the pool, not a caller-supplied client.
  assert.match(body, /pool\.connect\(\)/);
  assert.ok(!/client:\s*PoolClient|fn:\s*\([^)]*client/.test(body),
    "the wrapper accepts a transaction from the caller and would inherit its rollback");
  // Two separate acquisitions: start and finish are independently durable.
  const acquisitions = [...body.matchAll(/pool\.connect\(\)/g)].length;
  assert.equal(acquisitions, 2, `expected start and finish to each own a connection, saw ${acquisitions}`);
});

test("S5C3-24 a failing liveness write does not fail the job it observes", () => {
  const wrapper = readFileSync("src/lib/ops/job-run.ts", "utf8");
  // A log that can abort the purge is worse than no log.
  assert.match(wrapper, /catch\s*\{?[\s\S]{0,80}could not record job start/);
  assert.match(wrapper, /could not record job finish/);
  assert.ok(!/throw new Error\("could not record/.test(wrapper),
    "the wrapper throws when its own bookkeeping fails");
});
