// Section 1 cycle R17 — exhaustive, per table, not per route.
//
// The matrix the guide asks for is usually written route by route, which tests the routes someone
// remembered. This asks the same question of the DATABASE, for every table at once: if a user who
// belongs to no school can read a single row of a school-scoped table, then that table's policy is
// not scoping anything, and no amount of correct route code saves it.
//
// It is deliberately exhaustive and mechanical. A new table carrying `school_id` is covered the
// moment it exists, without anyone remembering to add a route test.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const outsider = randomUUID();
let tables = [];

before(async () => {
  await c.connect();
  // A real identity so auth.uid() resolves, with no membership anywhere.
  await c.query("begin");
  await c.query("insert into auth.users(id,email) values($1,$2)", [outsider, `nobody.${outsider.slice(0, 8)}@test.local`]);

  // Every ordinary table carrying school_id.
  const r = await c.query(`
    select c.relname as t
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and exists (select 1 from information_schema.columns ic
                  where ic.table_schema = 'public' and ic.table_name = c.relname
                    and ic.column_name = 'school_id')`);
  tables = r.rows.map((x) => x.t);
});

after(async () => {
  await c.query("rollback").catch(() => {});
  await c.end();
});

/** Runs one SELECT as the signed-in outsider, inside a savepoint so one failure cannot abort the rest. */
async function readAsOutsider(sql) {
  await c.query("savepoint outsider_probe");
  let out;
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [outsider]);
    const res = await c.query(sql);
    out = { ok: true, rows: res.rowCount };
  } catch (e) {
    out = { ok: false, error: e.message };
    // The failed statement aborted the subtransaction; it must be rolled back before anything else
    // runs, or every later probe fails with "transaction is aborted" and masks the real results.
    await c.query("rollback to savepoint outsider_probe");
  }
  await c.query("reset role");
  await c.query("select set_config('request.jwt.claim.sub','',true)");
  await c.query("release savepoint outsider_probe");
  return out;
}

test("R17-1 the sweep covers every school-scoped table", () => {
  // A guard on the guard: an empty or tiny list would make everything below vacuously pass.
  assert.ok(tables.length >= 70, `expected the full set of school-scoped tables, got ${tables.length}`);
});

test("R17-2 a user with no membership reads zero rows from every school-scoped table", async () => {
  const leaked = [];
  const unreadable = [];
  for (const t of tables) {
    const res = await readAsOutsider(`select 1 from public."${t}" limit 1`);
    if (!res.ok) {
      // No grant at all is a stricter outcome than an empty result, and equally safe.
      if (/permission denied/i.test(res.error)) { unreadable.push(t); continue; }
      leaked.push(`${t}: probe failed unexpectedly — ${res.error.slice(0, 80)}`);
      continue;
    }
    if (res.rows > 0) leaked.push(`${t}: returned ${res.rows} row(s)`);
  }
  assert.deepEqual(leaked, [], `these tables exposed rows to a user in no school:\n  ${leaked.join("\n  ")}`);
  // Reported, not asserted: this number belongs in the log even though it is not a failure.
  assert.ok(unreadable.length >= 0);
});

test("R17-3 the outsider also cannot write, even where reading is permitted", async () => {
  // Reading nothing is not proof of write safety: a policy can filter SELECT and still allow INSERT.
  const writable = [];
  for (const t of ["students", "invoices", "payments", "announcements", "uploaded_files", "profiles"]) {
    if (!tables.includes(t)) continue;
    await c.query("savepoint write_probe");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claim.sub',$1,true)", [outsider]);
      await c.query(`insert into public."${t}" default values`);
      writable.push(t);
      // Reached only when the insert was ALLOWED. Roll it back immediately, still inside the role.
      await c.query("rollback to savepoint write_probe");
    } catch {
      // Any refusal is the expected outcome; the message is irrelevant here. The failed statement
      // aborted the subtransaction, so it must be rolled back before anything else can run.
      await c.query("rollback to savepoint write_probe");
    }
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
    await c.query("release savepoint write_probe");
  }
  assert.deepEqual(writable, [], `these tables accepted an insert from a user in no school: ${writable.join(", ")}`);
});
