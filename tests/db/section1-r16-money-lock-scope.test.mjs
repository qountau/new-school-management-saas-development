// Section 1 cycle R16 — the money-period advisory lock is a cross-tenant shared resource.
//
// `_money_period_lock(school, date)` takes a transaction-scoped advisory lock keyed on school+month.
// It reaches no permission check, and the RPC scope audit therefore records it as a residual risk
// rather than a pass. This suite makes that risk concrete instead of leaving it as a sentence in a
// log: prove the lock is per-school (a lock held for A does not block B), which is the property that
// keeps the blast radius at "your own school".
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.DATABASE_URL;
const root = new pg.Client({ connectionString: url });
const holder = new pg.Client({ connectionString: url });
const probe = new pg.Client({ connectionString: url });
let A, B;

before(async () => {
  await Promise.all([root.connect(), holder.connect(), probe.connect()]);
  // Two synthetic schools; the lock is keyed on the id, so only the key matters here.
  const mk = async (name) => (await root.query(
    "insert into public.schools(name,slug,school_type,status) values($1,$2,'primary','active') returning id",
    [name, `${name.toLowerCase().replace(/\s+/g, "-")}-${randomUUID().slice(0, 8)}`],
  )).rows[0].id;
  A = await mk(`Lock A ${randomUUID().slice(0, 6)}`);
  B = await mk(`Lock B ${randomUUID().slice(0, 6)}`);
});

after(async () => {
  await holder.query("rollback").catch(() => {});
  // The schools were created outside a transaction; remove them and their settings row.
  await root.query("delete from public.school_settings where school_id = any($1)", [[A, B]]).catch(() => {});
  await root.query("delete from public.schools where id = any($1)", [[A, B]]).catch(() => {});
  await Promise.all([root.end(), holder.end(), probe.end()]);
});

test("R16-11 the money lock for school A does not block school B", async () => {
  // Hold A's lock in an open transaction.
  await holder.query("begin");
  await holder.query("select public._money_period_lock($1, current_date)", [A]);

  // B must still be able to take its own lock, quickly. If the key were global, this would block.
  const started = Date.now();
  await probe.query("begin");
  await probe.query("select set_config('statement_timeout','3000',true)");
  await probe.query("select public._money_period_lock($1, current_date)", [B]);
  const elapsed = Date.now() - started;
  await probe.query("commit");

  assert.ok(elapsed < 2500, `locking B while A is held must not wait; took ${elapsed}ms`);
  await holder.query("rollback");
});

test("R16-12 the same school and month contend, so the lock really is doing something", async () => {
  // The negative control. Without this, R16-11 would also pass if `_money_period_lock` did nothing
  // at all — which would be a different and more serious finding.
  await holder.query("begin");
  await holder.query("select public._money_period_lock($1, current_date)", [A]);

  await probe.query("begin");
  await probe.query("select set_config('statement_timeout','700',true)");
  await assert.rejects(
    () => probe.query("select public._money_period_lock($1, current_date)", [A]),
    /statement timeout|canceling statement/i,
    "a second lock on the same school and month must wait, and a short timeout must surface that",
  );
  await probe.query("rollback").catch(() => {});
  await holder.query("rollback");
});

test("R16-13 the lock is released when the transaction ends, not left held", async () => {
  // A lock that outlives its transaction would slowly block a school's finance writes forever.
  await holder.query("begin");
  await holder.query("select public._money_period_lock($1, current_date)", [A]);
  await holder.query("rollback");

  await probe.query("begin");
  await probe.query("select set_config('statement_timeout','2000',true)");
  const started = Date.now();
  await probe.query("select public._money_period_lock($1, current_date)", [A]);
  assert.ok(Date.now() - started < 1500, "the lock must be free once the previous transaction ended");
  await probe.query("commit");
});
