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

/** Two rows carrying this run's tag, inserted through `conn` so the caller can delete them. */
async function sentinel(conn, tag) {
  await conn.query(`insert into public.storage_cleanup_runs (dry_run, grace_hours, status, completed_at)
    values (true, ${Number(tag)}, 'completed', now() - interval '1 hour'),
           (true, ${Number(tag)}, 'completed', now() - interval '2 hour')`);
}

test("C15-35 the reader never commits a transaction its caller opened", async () => {
  // MEASURED defect in the helper's first version: it ran `begin read only … commit`, and a
  // `commit` inside a caller's open transaction ends the CALLER's transaction. A test that had
  // deleted run rows inside its own transaction had that delete committed by the helper.
  const { latestRuns } = await import("../../src/lib/ops/latest-runs.ts");
  const conn = await pool.connect();
  // grace_hours is constrained to 24..720, so the tag lives inside that range. It is declared
  // outside the try block because the assertion after the rollback still needs it.
  const tag = `${300 + (Date.now() % 400)}`;
  try {
    await conn.query("begin");
    // MEASURED, in CI: this test read a table it never seeded, so it passed on a database that
    // happened to hold rows from an earlier run and failed on a fresh one ("the read helper
    // committed its caller's transaction" was the wrong diagnosis — the table was simply empty,
    // so `survivors > 0` could not hold however correct the helper was). The rows are seeded
    // here, inside the same transaction, which is also the only version that tests the claim:
    // the helper must neither commit this delete nor lose these rows.
    // Two sentinel rows, tagged with a value unique to THIS run, so the assertion at the end is
    // about these rows rather than about "the table happened to be non-empty". MEASURED: a fixed
    // tag collided with rows an earlier sabotaged run had committed, and the test then blamed the
    // helper for leftovers it had not caused.
    await sentinel(conn, tag);
    const inside = await latestRuns(conn, ["r2-cleanup"]);
    // The helper must see the caller's uncommitted view: the rows it just inserted are the newest,
    // so a reader that opened its own transaction would report a time from before them.
    assert.ok(inside["r2-cleanup"].last_run_at !== null,
      "the helper did not see the caller's own uncommitted rows");
    // If the helper committed, this rollback is a no-op and the rows are gone for good.
    await conn.query("rollback");
  } finally {
    conn.release();
  }
  // MEASURED: the first version asserted "the table still has any row at all", which passed on a
  // database that other runs had left populated and failed on an empty one — a fixture-dependent
  // test that reported the wrong cause ("committed its caller's transaction") for a table that was
  // simply empty. The sentinels are what this test created, so their survival is the claim.
  const survivors = (await client.query(
    "select count(*)::int n from public.storage_cleanup_runs where grace_hours = $1", [Number(tag)])).rows[0].n;
  assert.equal(survivors, 0, "the read helper committed its caller's rollback");
  await client.query("delete from public.storage_cleanup_runs where grace_hours = $1", [Number(tag)]);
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
