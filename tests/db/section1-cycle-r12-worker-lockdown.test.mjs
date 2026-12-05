// Cycle R12 — least-privilege enforcement for the worker roles, and a guard against
// the "master lockdown" script that removes access they legitimately need.
//
// The proposed lockdown does: worker roles NOINHERIT; REVOKE ALL ON ALL TABLES from
// the three worker roles and PUBLIC in public+auth; ALTER DEFAULT PRIVILEGES so
// future tables are locked too.
//
// Measured against migration 20261203000023 on a fresh database, three of those
// goals were ALREADY satisfied (worker roles are NOINHERIT, PUBLIC holds nothing,
// and a new table grants nothing to anyone), so the only net effect was removing
// `maintenance_service`'s deliberate grants on storage_cleanup_cursors
// (db/migrations/20261202000007_storage_reservations_and_lifecycle.sql:126).
//
// That grant is the direct-read path for an operator/cleanup task. The R2 cleanup
// cron does NOT use it — src/app/api/cron/r2-cleanup/route.ts reaches the cursor
// only through SECURITY DEFINER functions — which is why the block does not break
// the cron. Removing it is still worth doing: it removes a direct read of a
// worker-internal table, so worker access flows through audited definers only.
// This test asserts the *tightened* contract plus the invariants the cron needs.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const q = async (sql, params = []) => (await c.query(sql, params)).rows;

/** Run one statement as a worker role inside a savepoint; always restores state. */
async function asWorker(role, sql, params = []) {
  await c.query("savepoint w");
  try {
    await c.query(`set local role ${role}`);
    const r = await c.query(sql, params);
    await c.query("rollback to savepoint w");
    return {ok: true, rows: r.rowCount};
  } catch (e) {
    await c.query("rollback to savepoint w");
    return {ok: false, code: e.code, message: String(e.message)};
  } finally {
    await c.query("reset role").catch(() => undefined);
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");   // savepoints (asWorker) require an enclosing transaction
});
after(async () => {
  await c.query("rollback").catch(() => undefined);
  await c.end();
});

describe("R12-01 worker roles hold the least privilege they need", () => {
  test("the three worker roles are NOINHERIT and cannot log in", async () => {
    const rows = await q(`select rolname, rolinherit, rolcanlogin
                            from pg_roles
                           where rolname in ('maintenance_service','settlement_service','sms_service')
                           order by 1`);
    assert.equal(rows.length, 3);
    for (const r of rows) {
      assert.equal(r.rolinherit, false, `${r.rolname} must be NOINHERIT`);
      assert.equal(r.rolcanlogin, false, `${r.rolname} must not be a login role`);
    }
  });

  test("no worker role holds a grant on a table that is not its own working state", async () => {
    // The only legitimate worker table grant is maintenance_service's own cleanup
    // cursor table. Anything else — and any table carrying school_id — is a breach.
    const rows = await q(`
      select g.grantee, g.table_name
        from information_schema.role_table_grants g
       where g.table_schema = 'public'
         and g.grantee in ('maintenance_service','settlement_service','sms_service')
       order by 1, 2`);
    const unexpected = rows.filter((r) => r.table_name !== "storage_cleanup_cursors");
    assert.deepEqual(unexpected, [], "worker roles must not hold tenant table grants");
  });

  test("no worker role can read any table carrying school_id", async () => {
    const rows = await q(`
      select g.grantee, g.table_name
        from information_schema.role_table_grants g
        join information_schema.columns col
          on col.table_schema = 'public' and col.table_name = g.table_name
         and col.column_name = 'school_id'
       where g.table_schema = 'public'
         and g.grantee in ('maintenance_service','settlement_service','sms_service')`);
    assert.deepEqual(rows.map((r) => `${r.grantee}:${r.table_name}`), []);
  });

  test("the app role can reach no worker RPC", async () => {
    const rows = await q(`
      select p.proname
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and p.proname = any($1::text[])
         and (has_function_privilege('authenticated', p.oid, 'EXECUTE')
           or has_function_privilege('anon', p.oid, 'EXECUTE'))
       order by 1`, [[
      "cleanup_settlement_tokens", "claim_sms_outbox", "claim_platform_orders_for_reconciliation",
      "run_auto_invoicing_tracked", "run_reminder_generation", "recover_stale_sms",
      "mark_lapsed_subscriptions_past_due", "try_acquire_worker_lease", "claim_file_deletions",
      "peek_file_deletions", "advance_storage_cleanup_cursor", "record_storage_cleanup_run",
      "report_sms_delivery_owned", "release_worker_lease",
    ]]);
    assert.deepEqual(rows.map((r) => r.proname), [],
      "a compromised app user must not be able to invoke a worker RPC");
  });

  test("no table in public or auth carries a PUBLIC privilege entry", async () => {
    const rows = await q(`
      select c.relname
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public','auth')
         and c.relkind in ('r','v','S')
         and c.relacl is not null and c.relacl::text ~ '\\{='`);
    // NOTE: do not query information_schema.role_table_grants for grantee='PUBLIC'
    // without filtering table_schema — it returns pg_catalog/information_schema rows
    // (189 of them here) and reads as a catastrophic finding that does not exist.
    assert.deepEqual(rows.map((r) => r.relname), []);
  });

  test("a newly created table grants nothing to anon, authenticated or the workers", async () => {
    // This is why the ALTER DEFAULT PRIVILEGES half of the proposed block is a no-op:
    // the schema default is already deny. Every migration additionally issues an
    // explicit `revoke ... from public,anon,authenticated` per table.
    try {
      await c.query("create table public.zz_r12_default_probe(id int)");
      const r = await q(`select has_table_privilege('anon','public.zz_r12_default_probe','SELECT') anon,
                                has_table_privilege('authenticated','public.zz_r12_default_probe','SELECT') auth,
                                has_table_privilege('maintenance_service','public.zz_r12_default_probe','SELECT') worker`);
      assert.deepEqual(r[0], {anon: false, auth: false, worker: false});
    } finally {
      await c.query("drop table if exists public.zz_r12_default_probe");
    }
  });
});

describe("R12-02 the R2 cleanup cron still works through definers only", () => {
  // src/app/api/cron/r2-cleanup/route.ts issues exactly these calls as
  // maintenance_service. If a future migration makes one of them require a direct
  // table grant, the cleanup job breaks silently at 04:00 — so assert each one.
  const calls = [
    ["cursor read", "select public.storage_cleanup_cursor($1)", ["r2-cleanup"]],
    ["cursor advance", "select public.advance_storage_cleanup_cursor($1,$2,$3)", ["r2-cleanup", "token", 5]],
    ["lease acquire", "select public.try_acquire_worker_lease($1,$2)", ["r2-cleanup", 120]],
    ["lease release", "select public.release_worker_lease($1,$2::uuid)", ["r2-cleanup", "00000000-0000-4000-8000-000000000001"]],
    ["peek deletions", "select * from public.peek_file_deletions($1)", [5]],
    ["claim deletions", "select * from public.claim_file_deletions($1)", [5]],
    ["referenced paths", "select * from public.storage_referenced_paths($1::text[])", [["uploads/x"]]],
  ];
  for (const [label, sql, params] of calls) {
    test(`r2-cleanup: ${label} succeeds as maintenance_service`, async () => {
      const r = await asWorker("maintenance_service", sql, params);
      assert.equal(r.ok, true, `${label} failed: ${r.code} ${r.message}`);
    });
  }

  test("maintenance_service cannot read any worker-internal table directly", async () => {
    // The tightened contract: worker data is reachable only through audited definers,
    // so a compromised worker credential cannot bulk-scan its own operational tables.
    for (const table of ["storage_cleanup_cursors", "worker_leases", "uploaded_files"]) {
      const r = await asWorker("maintenance_service", `select * from public.${table}`);
      assert.equal(r.ok, false, `${table} must not be directly readable by a worker role`);
      assert.equal(r.code, "42501", `${table}: expected permission denied, got ${r.code}`);
    }
  });
});
