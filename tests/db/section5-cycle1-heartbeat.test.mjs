/**
 * Section 5, cycle 1 — C15-04, measured against a real database.
 *
 * The unit suite asserts the shape of the heartbeat. This one asserts the two claims that
 * actually decide whether a monitor can be trusted:
 *
 *   1. A job with NO evidence reads as `null` and is stale — never as "just ran". The first
 *      deployment that fails to schedule must look broken, not healthy.
 *   2. The reader is not the purge role. MEASURED: `authenticated` and `anon` cannot execute
 *      `ops_job_heartbeat()` at all, so the unauthenticated HTTP route reaches it through the
 *      privileged pool and cannot be repurposed to read anything else.
 *
 * The empty case is produced by deleting the run rows inside a transaction that is rolled back,
 * so the fixture database is left exactly as it was found (the c13 experience: a probe must not
 * corrupt the gate it shares a database with).
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL;
assert.ok(url, "DATABASE_URL is required");
let client;
let pool;

before(async () => {
  client = new pg.Client({ connectionString: url });
  await client.connect();
  pool = new pg.Pool({ connectionString: url, max: 2 });
});

after(async () => {
  await client?.end();
  await pool?.end();
});

test("C15-31 the reader returns one row per known job, and nothing else", async () => {
  const rows = (await client.query("select * from public.ops_job_heartbeat() order by job")).rows;
  // Cycle 3 (finding S5-11) widened the set from the three jobs that happened to have run tables
  // to every scheduled job. The contract that matters is unchanged: one row per job, three
  // columns, no more.
  assert.deepEqual(rows.map((r) => r.job).sort(), [
    "invoices", "late-fees", "platform-renewals", "platform-sync",
    "r2-cleanup", "reminders", "retention", "sms",
  ]);
  for (const row of rows) {
    // The contract is exactly these three columns; a wider row would be an information leak.
    assert.deepEqual(Object.keys(row).sort(), ["job", "last_run_at", "last_status"]);
  }
});

test("C15-32 a job with no run evidence reads as null and is stale", async () => {
  const { latestRuns, isStale } = await import("../../src/lib/ops/latest-runs.ts");
  const conn = await pool.connect();
  // Self-contained on purpose: this database is shared with the rest of the gate, so the test
  // seeds its own evidence instead of assuming rows are present, and rolls all of it back.
  try {
    await conn.query("begin");
    await conn.query(
      `insert into public.retention_runs (job, dry_run, retain_days, rows_affected, status, started_at, completed_at)
       values ('students', true, 30, 0, 'completed', now(), now())`,
    );
    const withEvidence = await latestRuns(conn, ["retention"]);
    assert.ok(withEvidence.retention.last_run_at, "seeded evidence was not visible to the reader");

    await conn.query("delete from public.retention_runs");
    const inside = await latestRuns(conn, ["retention"]);
    assert.equal(inside.retention.last_run_at, null, "an empty run table reported a timestamp");
    assert.equal(inside.retention.age_hours, null);
    assert.equal(isStale(inside.retention, { interval_hours: 24, grace_hours: 6 }), true,
      "a job that has never run must be stale, not fresh");
  } finally {
    await conn.query("rollback").catch(() => undefined);
    conn.release();
  }
});

test("C15-35 the reader never commits a transaction its caller opened", async () => {
  // MEASURED defect in the helper's first version: it ran `begin read only … commit`, and a
  // `commit` inside a caller's open transaction ends the CALLER's transaction. A test that had
  // deleted run rows inside its own transaction had that delete committed by the helper.
  const { latestRuns } = await import("../../src/lib/ops/latest-runs.ts");
  const conn = await pool.connect();
  try {
    await conn.query("begin");
    await conn.query("delete from public.storage_cleanup_runs");
    const inside = await latestRuns(conn, ["r2-cleanup"]);
    assert.equal(inside["r2-cleanup"].last_run_at, null, "the helper did not see the caller's own view");
    // If the helper committed, this rollback is a no-op and the rows are gone for good.
    await conn.query("rollback");
  } finally {
    conn.release();
  }
  const survivors = (await client.query("select count(*)::int n from public.storage_cleanup_runs")).rows[0].n;
  assert.ok(survivors > 0, "the read helper committed its caller's transaction");
});

test("C15-33 the purge and application roles cannot execute the reader directly", async () => {
  const r = await client.query(`
    select
      has_function_privilege('authenticated','public.ops_job_heartbeat()','execute') as app,
      has_function_privilege('anon','public.ops_job_heartbeat()','execute') as anon,
      has_function_privilege('maintenance_service','public.ops_job_heartbeat()','execute') as maintenance,
      has_function_privilege('service_role','public.ops_job_heartbeat()','execute') as service`);
  const row = r.rows[0];
  assert.equal(row.app, false, "the runtime application role can read the run history directly");
  assert.equal(row.anon, false, "anon can read the run history");
  assert.equal(row.maintenance, false, "the purge role was widened to read the run history");
  assert.equal(row.service, true, "the HTTP layer has no way to reach the reader");
});

test("C15-34 the reader is a definer function with a pinned search_path", async () => {
  const r = await client.query(`
    select prosecdef, proconfig::text as cfg, provolatile
    from pg_proc where proname = 'ops_job_heartbeat'`);
  assert.equal(r.rowCount, 1);
  assert.equal(r.rows[0].prosecdef, true, "not SECURITY DEFINER, so it cannot read as its owner");
  assert.match(r.rows[0].cfg ?? "", /search_path=pg_catalog, ?public/,
    "an unpinned search_path lets a caller shadow the tables it reads");
  assert.equal(r.rows[0].provolatile, "s", "a reporting reader must be STABLE, not VOLATILE");
});
