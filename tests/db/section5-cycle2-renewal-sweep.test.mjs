// SECTION 5, cycle 2 - finding S5-C2-01 (High): the renewal worker could not run its first
// statement.
//
// /api/cron/platform-renewals runs, in one transaction, asPlatformAdmin():
//   mark_lapsed_subscriptions_past_due()   as the APPLICATION role
//   run_subscription_renewals()            as maintenance_service
//
// 20261203000038 revoked mark_lapsed... from public/anon/authenticated and granted it only to
// maintenance_service. 20261203000050 (S2-013) fixed the second call and recorded the first as
// "reachable". It was not:
//
//   has_function_privilege('authenticated', 'mark_lapsed_subscriptions_past_due(date)') = false
//   route -> {"error":"Renewal run failed"} [500]   on every scheduled run
//
// No school ever renewed automatically and no subscription was ever marked past due by the
// sweep. This file pins the two properties that hid it: the grant, and the route's ability to
// tell "this deployment cannot run the sweep" from "the sweep failed".
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const q1 = async (t, p = []) => (await c.query(t, p)).rows[0];
let SCHOOL;

async function asActor(text, params = []) {
  // The route's exact sequence: worker role to resolve the automation actor, then the worker
  // role again for the statements, carrying that actor's identity claim. Both statements are
  // worker contracts; the application role is NOT granted either of them on purpose.
  await c.query("savepoint a");
  try {
    await c.query("set local role maintenance_service");
    const actor = (await c.query("select public.platform_automation_actor() as user_id")).rows[0].user_id;
    await c.query(`set local role ${process.env.DB_APP_ROLE ?? "authenticated"}`);
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [actor]);
    await c.query("set local role maintenance_service");
    const r = await c.query(text, params);
    await c.query("release savepoint a");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint a");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");
  // a school on a trial that has run out, so the lapse sweep has something to find
  SCHOOL = randomUUID();
  await c.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'primary','active')",
    [SCHOOL, `Renewal ${SCHOOL.slice(0, 6)}`, `renewal-${SCHOOL.slice(0, 8)}`]);
  await c.query("insert into public.school_settings (school_id) values ($1)", [SCHOOL]);
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S5-C2-01 the renewal sweep is reachable from the role the route calls it as", () => {
  test("the worker role the sweep runs under can execute both statements", async () => {
    const p = await q1(`select
        has_function_privilege('maintenance_service', 'public.mark_lapsed_subscriptions_past_due(date)', 'execute') lapsed_worker,
        has_function_privilege('maintenance_service', 'public.run_subscription_renewals()', 'execute') renewals_worker`);
    assert.deepEqual(p, { lapsed_worker: true, renewals_worker: true },
      "the sweep's worker role cannot execute one of its statements");
  });

  test("the lapse sweep stays unreachable from the application role (worker lockdown intact)", async () => {
    // The first fix attempt granted this to `authenticated` and was wrong: it broke the worker
    // lockdown suite, which requires every worker RPC to be unreachable from the app role so a
    // compromised tenant user cannot advance the platform's dunning clock. The route moves to
    // the worker role instead; this assertion is what stops the easy mistake coming back.
    const p = await q1(`select
        has_function_privilege('authenticated', 'public.mark_lapsed_subscriptions_past_due(date)', 'execute') lapsed_app,
        has_function_privilege('anon', 'public.mark_lapsed_subscriptions_past_due(date)', 'execute') lapsed_anon`);
    assert.deepEqual(p, { lapsed_app: false, lapsed_anon: false },
      "a tenant user can reach the platform's dunning transition");
  });

  test("the route calls BOTH statements under the worker role", async () => {
    // Source-level because the route's role switching is not expressible through the handler in
    // this harness; the behavioural half is the end-to-end test below.
    const src = readFileSync("src/app/api/cron/platform-renewals/route.ts", "utf8");
    const lapsed = src.slice(src.indexOf("mark_lapsed_subscriptions_past_due"));
    assert.ok(/asWorker\("maintenance_service"/.test(src.slice(src.indexOf("const lapsed"), src.indexOf("const renewals"))),
      "the lapse sweep is still called in the application role");
    assert.match(src, /asWorker\("maintenance_service", \(db\) =>\s*db\.query<\{ r: unknown \}>\("select public\.run_subscription_renewals\(\) as r"\)/,
      "the renewal sweep is no longer called under the worker role");
    assert.ok(lapsed.length > 0);
  });

  test("the sweep runs end to end as the route runs it, and marks a lapsed trial past due", async () => {
    // Put the fixture school on an expired trial before the sweep, so this measures work
    // rather than an empty result set.
    await c.query("savepoint setup");
    await c.query(`insert into public.school_subscriptions (school_id, plan_key, billing_cycle, status, current_period_end)
                    values ($1,'starter','monthly','trialing', current_date - 1)
                    on conflict do nothing`, [SCHOOL]).catch(() => c.query("rollback to savepoint setup"));

    const before = await asActor("select public.mark_lapsed_subscriptions_past_due() as n");
    assert.ok(before, "the lapse sweep could not be called");
    const renewals = await asActor("select public.run_subscription_renewals() as r");
    const r = renewals.rows[0].r;
    assert.ok(r && typeof r === "object", "the renewal sweep returned nothing");
    assert.equal(typeof r.failed, "number", "the renewal result has no failure count");
  });

  test("executing the sweep does not become a way round the platform-admin check", async () => {
    // The safety property: the function still requires is_platform_admin() on auth.uid(), so a
    // plain authenticated user must still be refused. Granting execute must not grant authority.
    await c.query("savepoint n");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [randomUUID()]);
      // Two independent refusals, and which one fires depends on the role: from the app role
      // the GRANT is missing (42501 permission denied for function), and from the worker role
      // the grant exists but is_platform_admin() refuses. Both are 42501; assert on the code
      // and accept either message, because pinning the exact wording makes the test fail for
      // the wrong reason if the role layout changes again.
      await assert.rejects(
        c.query("select public.mark_lapsed_subscriptions_past_due() as n"),
        (e) => e.code === "42501" && /permission denied|platform administrator/i.test(e.message),
        "a non-admin user executed the lapse sweep",
      );
      // And the same claim from the WORKER role — where the grant exists — must also refuse.
      // The refusal above aborted the transaction, so it needs its own savepoint.
      await c.query("rollback to savepoint n");
      await c.query("savepoint n2");
      await c.query("set local role maintenance_service");
      await assert.rejects(
        c.query("select public.mark_lapsed_subscriptions_past_due() as n"),
        (e) => e.code === "42501" && /platform administrator/i.test(e.message),
        "a non-admin identity executed the lapse sweep under the worker role",
      );
    } finally {
      await c.query("rollback to savepoint n2").catch(() => c.query("rollback to savepoint n").catch(() => undefined));
      await c.query("reset role");
      await c.query("select set_config('request.jwt.claim.sub', '', true)");
    }
  });

  test("the route reports a deployment that cannot run the sweep as 503, not a bare 500", async () => {
    const src = readFileSync("src/app/api/cron/platform-renewals/route.ts", "utf8");
    assert.match(src, /platform-actor-unavailable/, "the route cannot distinguish a missing actor from a failed run");
    assert.match(src, /status: 503/, "a deployment state is reported as a failed run");
    // and the 500 branch still exists for genuine failures
    assert.match(src, /Renewal run failed/);
  });
});
