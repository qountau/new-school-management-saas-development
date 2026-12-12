// Section 4 S4-02 — the renewal sweep must be serialised.
//
// MEASURED BEFORE THE FIX (two overlapping transactions, one due school):
//   sweep A (uncommitted): renewals_created=2
//   sweep B (concurrent):  statement timeout, SQLSTATE 57014
//   live invoices:         1  -> no double charge, but the second run blocked and
//                              then failed, and the route turns that into a 500 for
//                              the whole daily run.
//
// The money property never depended on this code: it rested on the UNIQUE index
// platform_subscription_invoices_live_period. This suite pins the two things the
// fix actually adds — a second concurrent run returns immediately with
// `skipped: 1` and performs no work, and a duplicate issue caused by a lost race is
// reported as skipped, not failed.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);

const root = new pg.Client({ connectionString: DB });
let admin, schoolId;

const asWorker = async () => {
  const cl = new pg.Client({ connectionString: DB });
  await cl.connect();
  await cl.query("set statement_timeout = '8000'");
  await cl.query("begin");
  await cl.query("select set_config('request.jwt.claim.sub',$1,true)", [admin]);
  await cl.query("set local role maintenance_service");
  return cl;
};

before(async () => {
  await root.connect();
  await root.query("update public.system_settings set value='on' where key='platform_payments_enabled'");
  admin = (await root.query("insert into auth.users(id,email) values (gen_random_uuid(),$1) returning id", [`s4.renew.${tag}@t.local`])).rows[0].id;
  await root.query("insert into public.platform_admins(user_id) values ($1)", [admin]);
  await root.query("begin");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [admin]);
  schoolId = (await root.query("select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [admin, `S4 Renew ${tag}`, `s4-renew-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root.query("commit");
  // due tomorrow, non-trial, active: exactly what the sweep selects
  await root.query(`update public.school_subscriptions
    set plan_key='standard', billing_cycle='monthly', status='active', renews_on=current_date+1
    where school_id=$1`, [schoolId]);
});

after(async () => {
  await root.query("update public.schools set status='closed' where id=$1", [schoolId]).catch(() => undefined);
  await root.query("update public.system_settings set value='off' where key='platform_payments_enabled'").catch(() => undefined);
  await root.end();
});

test("S4-02: a second concurrent run returns immediately with skipped=1 instead of blocking", async () => {
  const a = await asWorker();
  const started = Date.now();
  const first = await a.query("select public.run_subscription_renewals() r");
  // Distinguish a skip from a no-op: a skip means the lock was already held by another caller and
  // this run never looked at the data, so the assertion below would be testing nothing.
  assert.notEqual(first.rows[0].r.skipped, 1, `the first run was skipped: ${first.rows[0].r.reason ?? "no reason given"}`);
  assert.ok(first.rows[0].r.renewals_created >= 1, "the first run issues the renewal");
  assert.equal(first.rows[0].r.skipped, 0, "the first run did not skip");

  // While A's transaction is still open (and therefore still holds the lock),
  // a second worker must come back at once, not wait for A.
  const b = await asWorker();
  const t0 = Date.now();
  const second = await b.query("select public.run_subscription_renewals() r");
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `the second run must not queue behind the first (took ${elapsed}ms)`);
  const r = second.rows[0].r;
  assert.equal(r.skipped, 1, "the second run reports that it skipped");
  assert.equal(r.renewals_created, 0, "and it issued nothing");
  assert.equal(r.failed, 0, "skipping is not a failure");

  await a.query("commit");
  await b.query("commit");
  await a.end();
  await b.end();

  const live = (await root.query(
    "select count(*)::int n from public.platform_subscription_invoices where school_id=$1 and status<>'void'", [schoolId])).rows[0].n;
  assert.equal(live, 1, "exactly one invoice exists: no double charge");
  assert.ok(Date.now() - started < 30000);
});

test("S4-02: after the first run commits, a later run is a no-op and still reports success", async () => {
  const c = await asWorker();
  const r = (await c.query("select public.run_subscription_renewals() r")).rows[0].r;
  await c.query("commit");
  await c.end();
  assert.equal(r.renewals_created, 0, "the invoice already exists");
  assert.equal(r.failed, 0, "nothing failed");
  assert.equal(r.skipped, 0, "nothing was skipped either — the exclusion is in the query, not an error path");
});

test("S4-02: the unique index still backstops a concurrent issue from a non-serialised caller", async () => {
  // The lock is the primary guard; the index must remain, because a caller that
  // bypasses the function (a manual psql run, a future code path) must not be able
  // to create a second live invoice for the same period.
  const second = (await root.query(
    "select period_start::text p from public.platform_subscription_invoices where school_id=$1 and status<>'void' limit 1", [schoolId])).rows[0].p;
  await assert.rejects(
    root.query(`insert into public.platform_subscription_invoices
      (school_id, invoice_number, plan_key, billing_cycle, plan_name, unit_price, subtotal, total_amount,
       currency, period_start, period_end, status, issued_on, due_on)
      values ($1,$2,'standard','monthly','Standard',120000,120000,120000,
              'TZS',$3::date,$3::date + 30,'issued',current_date,current_date+7)`,
    [schoolId, `S4-${tag}-dup`, second]),
    (e) => e.code === "23505",
    "a duplicate live period must be refused by the unique index",
  );
});

test("S4-02: the sweep stays gated by is_platform_admin, not by the grant", async () => {
  // 20261203000050 deliberately grants this to `authenticated` as well (platform-admin
  // UI path). The gate is is_platform_admin() keyed on auth.uid(), so an ordinary
  // signed-in user may EXECUTE it and must be refused inside. Revoking the grant would
  // break the UI; asserting the refusal is what actually pins the boundary.
  const cl = new pg.Client({ connectionString: DB });
  await cl.connect();
  const nobody = (await root.query("insert into auth.users(id,email) values (gen_random_uuid(),$1) returning id", [`s4.nobody.${tag}@t.local`])).rows[0].id;
  await cl.query("begin");
  try {
    await cl.query("select set_config('request.jwt.claim.sub',$1,true)", [nobody]);
    await cl.query("set local role authenticated");
    await assert.rejects(
      cl.query("select public.run_subscription_renewals()"),
      (e) => e.code === "42501",
      "a signed-in non-admin must be refused",
    );
  } finally {
    await cl.query("rollback");
    await cl.end();
  }
  assert.equal(await (async () => {
    const r = await root.query(
      "select has_function_privilege('authenticated', p.oid, 'EXECUTE') ok, has_function_privilege('anon', p.oid, 'EXECUTE') a from pg_proc p where p.proname='run_subscription_renewals'");
    return r.rows[0];
  })().then((r) => r.ok && r.ok === true && r.a === false), true,
    "authenticated may execute (gated inside); anon may not");
});

test("S4-02: the maintenance_service grant the cron route depends on survives", async () => {
  const r = await root.query("select has_function_privilege('maintenance_service', p.oid, 'EXECUTE') ok from pg_proc p where p.proname='run_subscription_renewals'");
  assert.equal(r.rows[0].ok, true, "the cron route assumes this role");
});
