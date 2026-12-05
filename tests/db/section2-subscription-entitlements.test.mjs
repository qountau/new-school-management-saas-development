// SECTION 2 — F: subscription entitlements, plan limits and quota integrity.
//
// S2-014: _plan_internal() fell back to the TRIAL plan whenever no ACTIVE
// subscription row existed. That fallback is correct for a brand-new school with
// no subscription row at all, but it also fired for a school whose row exists and
// is cancelled/expired/past_due — silently re-granting trial capacity, which can
// be far larger than the plan the school stopped paying for (measured: a
// 20-student plan became 150). Every enforcement path (assert_*_limit,
// _adjust_capacity, _adjust_sms_reservation) resolves through this one function,
// so the silent upgrade applied to students, staff and SMS alike.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S;
let SMALL_PLAN;

const as = async (user, text, params = []) => {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
};
const root = (t, p = []) => c.query(t, p);
// The suite runs in one transaction, so a statement that raises would abort every
// later test. Use this when the point is to prove that something is REFUSED.
const rootRefused = async (t, p = []) => {
  await c.query("savepoint rr");
  try {
    const r = await c.query(t, p);
    await c.query("release savepoint rr");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint rr");
    throw e;
  }
};
const q1 = async (t, p = []) => (await root(t, p)).rows[0];
const plan = async (school) => q1(
  "select (public._plan_internal($1)).key k, (public._plan_internal($1)).max_students cap", [school]);

before(async () => {
  await c.connect();
  await c.query("begin");
  const platform = randomUUID();
  const owner = randomUUID();
  U.platform = platform;
  U.owner = owner;
  await root("insert into auth.users (id, email) values ($1,$2),($3,$4)",
    [platform, `plat.${tag}@ent.test`, owner, `own.${tag}@ent.test`]);
  await root("insert into public.profiles (id, full_name) values ($1,'Platform'),($2,'Owner') on conflict do nothing",
    [platform, owner]);
  await root("insert into public.platform_admins (user_id) values ($1)", [platform]);
  S = (await as(platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Ent ${tag}`, `ent-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;

  // S2-038: this suite needs a paid plan SMALLER than the trial allowance, because the
  // whole point of S2-014 is that a cancelled/expired subscription must not silently
  // fall back to the bigger trial capacity. The real catalogue does not contain one
  // (trial 150, standard 600, growth 2000), and this suite used to pass only because
  // leaked 20-seat test fixtures from quota-integrity happened to be present - the
  // tests were verifying behaviour against residue. Create the precondition explicitly
  // instead. Everything here runs inside the file's single transaction and is rolled
  // back in `after`, so nothing survives the suite.
  SMALL_PLAN = "ent_small_plan";
  await root("insert into public.subscription_plans(key,name,description,max_students,max_staff,max_sms_per_month,price_monthly,sort_order) values($1,'Ent small','Test plan smaller than trial',10,10,10,1000,900)", [SMALL_PLAN]);
});

after(async () => { await c.query("rollback"); await c.end(); });

describe("S2-014 inactive subscriptions must not regain capacity", () => {
  test("an active subscription grants its own plan's capacity", async () => {
    // S2-038: use the explicit small paid plan rather than whatever the catalogue
    // happens to contain. Picking "the smallest non-trial plan" made this test depend
    // on residue: on a clean database standard(600) is the answer and is larger than
    // trial(150), so the scenario it is meant to protect never occurs.
    const p = await q1("select key, max_students, max_staff from public.subscription_plans where key=$1", [SMALL_PLAN]);
    await root("update public.school_subscriptions set plan_key=$2, status='active' where school_id=$1", [S, p.key]);
    const r = await plan(S);
    assert.equal(r.k, p.key, "the active plan is used verbatim");
    assert.equal(String(r.cap), String(p.max_students));
  });

  for (const status of ["cancelled", "expired", "past_due"]) {
    test(`a ${status} subscription cannot fall back to a larger trial allowance`, async () => {
      const small = await q1("select key, max_students from public.subscription_plans where key=$1", [SMALL_PLAN]);
      const trial = await q1("select max_students from public.subscription_plans where key='trial'");
      await root("update public.school_subscriptions set plan_key=$2, status='active' where school_id=$1", [S, small.key]);
      assert.equal((await plan(S)).k, small.key);

      await root("update public.school_subscriptions set status=$2 where school_id=$1", [S, status]);
      const r = await plan(S);
      // The requirement is: never MORE capacity than the paid plan. Resolving to no
      // plan (fail closed) satisfies it; silently granting trial does not.
      assert.equal(r.k, null, `${status} must not silently resolve to ${r.k}`);
      assert.equal(String(r.cap), "null", "no capacity is granted");
      assert.ok(Number(trial.max_students) > Number(small.max_students),
        "fixture check: trial really is the bigger allowance, so this test means something");
    });
  }

  test("a school with no subscription row still gets trial (onboarding is preserved)", async () => {
    const owner = randomUUID();
    await root("insert into auth.users (id, email) values ($1,$2)", [owner, `new.${tag}@ent.test`]);
    await root("insert into public.profiles (id, full_name) values ($1,'New') on conflict do nothing", [owner]);
    await root("insert into public.profiles (id, full_name) values ($1,'New') on conflict do nothing", [owner]);
    const fresh = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
      [owner, `Fresh ${tag}`, `fresh-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
    await root("delete from public.school_subscriptions where school_id=$1", [fresh]);
    const r = await plan(fresh);
    assert.equal(r.k, "trial", "genuine onboarding must keep the trial plan");
    assert.ok(Number(r.cap) > 0);
  });

  test("reactivating the subscription restores capacity immediately", async () => {
    const p = await q1(`select key, max_students from public.subscription_plans
                         where is_active and key <> 'trial' order by max_students limit 1`);
    await root("update public.school_subscriptions set plan_key=$2, status='cancelled' where school_id=$1", [S, p.key]);
    assert.equal((await plan(S)).k, null);
    await root("update public.school_subscriptions set status='active' where school_id=$1", [S]);
    const r = await plan(S);
    assert.equal(r.k, p.key, "lookup is evaluated per call, so reactivation is instant");
    assert.equal(String(r.cap), String(p.max_students));
  });

  test("a cancelled school cannot actually add a student past its old capacity", async () => {
    // behavioural, not just the lookup: the guard must refuse the insert
    const p = await q1(`select key from public.subscription_plans
                         where is_active and key <> 'trial' order by max_students limit 1`);
    await root("update public.school_subscriptions set plan_key=$2, status='cancelled' where school_id=$1", [S, p.key]);
    await assert.rejects(
      rootRefused(`insert into public.students (school_id, first_name, last_name, admission_number, status)
            values ($1,'Blocked','Entrant',$2,'active')`, [S, `ENT-${tag}-X`]),
      (e) => e.code === "54000", "the capacity guard must fail closed with 54000");
    // and no partial row was left behind
    assert.equal((await q1("select count(*)::int n from public.students where school_id=$1 and last_name='Entrant'", [S])).n, 0);
  });
});
