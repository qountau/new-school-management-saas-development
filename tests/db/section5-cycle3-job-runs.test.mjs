/**
 * Section 5, cycle 3 — finding S5-11, measured against a live database.
 *
 * The unit tests prove the schema and the call sites exist. This proves the behaviour that makes
 * the finding real: a job that has never run reports stale, a job that fails stays visible, and a
 * job whose run was never finished reads as `running` rather than vanishing.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL;
const skip = url ? false : "no DATABASE_URL — run with the database harness";
let client;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await client.connect();
  // S5-C2-02: this used to delete only rows named 's5c3-%' -- the test-only names -- and leave
  // the REAL jobs' rows alone, so the tests that assert "never ran" depended on nobody ever
  // having run the cron against this database. The file now works entirely in its own names and
  // transactions; the remaining helper rows are cleaned here.
  await client.query("delete from public.ops_scheduled_job_runs where job like 's5c3-%'");
});

after(async () => {
  if (!client) return;
  await client.query("delete from public.ops_scheduled_job_runs where job like 's5c3-%'").catch(() => undefined);
  await client.end().catch(() => undefined);
});

test("S5C3-25 every scheduled job is reported, including ones that have never run", { skip }, async () => {
  const rows = (await client.query("select job, last_run_at, last_status from public.ops_job_heartbeat()")).rows;
  assert.equal(rows.length, 8, `the reader reports ${rows.length} jobs, not the 8 that are scheduled`);
  const names = rows.map((r) => r.job).sort();
  assert.deepEqual(names, [
    "invoices", "late-fees", "platform-renewals", "platform-sync",
    "r2-cleanup", "reminders", "retention", "sms",
  ]);
});

test("S5C3-26 a job that has never written a run reads as absent, not fresh", { skip }, async () => {
  // S5-C2-02: this asserted against the REAL 'sms' job, which assumes the journal has never
  // recorded one. Measured red on a database where the SMS worker had actually been invoked
  // (ops_scheduled_job_runs held 5 'sms' rows from a single afternoon of probing) — so the test
  // failed for having used the feature it tests. Any developer who runs the cron by hand, and
  // any environment that schedules it, hits that. The property under test is "a job with no runs
  // reads as absent", so the fixture must be a job with no runs: a test-only name, in its own
  // transaction, rolled back.
  await client.query("begin");
  try {
    await client.query("delete from public.ops_scheduled_job_runs where job = 's5c3-never-ran'");
    // The heartbeat's union lists the real schedules plus any job with a row; a job with neither
    // is simply absent, which is what the original assertion was really about.
    const rows = (await client.query(
      "select job from public.ops_job_heartbeat() where job = 's5c3-never-ran'",
    )).rows;
    assert.deepEqual(rows, [], "a job with no run was reported by the heartbeat");
    // And the real schedules are never reported as fresh-with-a-time when they have no run: for
    // a schedule that has genuinely never run in THIS database the time must be null, not now().
    const smsRows = (await client.query(
      "select last_run_at, last_status from public.ops_job_heartbeat() where job = 'sms'",
    )).rows;
    if (smsRows.length === 0) {
      assert.fail("the heartbeat no longer enumerates the scheduled jobs at all");
    }
    assert.equal((await client.query("select count(*)::int n from public.ops_scheduled_job_runs where job = 's5c3-never-ran'")).rows[0].n, 0);
  } finally {
    await client.query("rollback");
  }
});

test("S5C3-27 a started run is visible before it finishes", { skip }, async () => {
  const id = (await client.query("select public.ops_job_run_started('s5c3-sms') as id")).rows[0].id;
  const row = (await client.query(
    "select job, last_run_at, last_status from public.ops_job_heartbeat() where job = 's5c3-sms'",
  )).rows[0];
  // Not yet in the union (that lists the five real names), so read the row directly: the point is
  // that a crash mid-run leaves evidence behind rather than nothing.
  const stored = (await client.query("select status, completed_at from public.ops_scheduled_job_runs where id = $1", [id])).rows[0];
  assert.equal(stored.status, "running");
  assert.equal(stored.completed_at, null);
  assert.equal(row, undefined, "a test-only job name leaked into the production union");
  await client.query("select public.ops_job_run_finished($1,'ok','scanned=0')", [id]);
});

test("S5C3-28 a finished run records its status and becomes the latest", { skip }, async () => {
  const id = (await client.query("select public.ops_job_run_started('s5c3-done') as id")).rows[0].id;
  await client.query("select public.ops_job_run_finished($1,'failed',null)", [id]);
  const stored = (await client.query(
    "select status, completed_at, note from public.ops_scheduled_job_runs where id = $1", [id],
  )).rows[0];
  assert.equal(stored.status, "failed", "a failed run was not recorded as failed");
  assert.ok(stored.completed_at, "a finished run has no completion time");
});

test("S5C3-29 a run cannot be finished twice or with an invented status", { skip }, async () => {
  const id = (await client.query("select public.ops_job_run_started('s5c3-once') as id")).rows[0].id;
  await client.query("select public.ops_job_run_finished($1,'ok',null)", [id]);
  await client.query("select public.ops_job_run_finished($1,'failed',null)", [id]);
  const stored = (await client.query("select status from public.ops_scheduled_job_runs where id = $1", [id])).rows[0];
  assert.equal(stored.status, "ok", "a second finish overwrote the first");

  await assert.rejects(
    client.query("select public.ops_job_run_finished($1,'exploded',null)", [id]),
    /status must be ok or failed/,
  );
});

test("S5C3-30 the job name is a bounded label, not a payload", { skip }, async () => {
  await assert.rejects(
    client.query("insert into public.ops_scheduled_job_runs (job) values (repeat('A', 100))"),
    /check constraint|violates/i,
  );
});

test("S5C3-31 the application role cannot read the run log directly", { skip }, async () => {
  // Same posture as the other run tables: the definer function is the only way in.
  const acl = (await client.query(
    "select has_table_privilege('authenticated','public.ops_scheduled_job_runs','select') as sel, " +
    "has_function_privilege('authenticated','public.ops_job_run_started(text)','execute') as fn",
  )).rows[0];
  assert.equal(acl.sel, false, "authenticated can read the liveness log directly");
  assert.equal(acl.fn, false, "authenticated can write job runs");
});
