// S2-012 — the public payment page and the gateway verify path must be reachable
// by the ACTUAL runtime login, not only by the database owner.
//
// The app connects as RUNTIME_DATABASE_URL (NOINHERIT, member of `authenticated`).
// A grant to `authenticated` alone does not help it: without `SET ROLE` the login
// needs its own EXECUTE. That gap made /pay/<token> throw 42501 in production
// while every owner-scoped test passed, so this suite asserts reachability from
// the login AND that the secret-bearing config never becomes application-readable.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
if (!runtimeUrl) throw new Error("RUNTIME_DATABASE_URL is required (npm run db:provision-runtime creates the login it points at)");
const ownerUrl = process.env.DATABASE_URL;
if (!ownerUrl) throw new Error("DATABASE_URL is required");

const rt = new pg.Client({ connectionString: runtimeUrl });
const owner = new pg.Client({ connectionString: ownerUrl });
const code = (p) => p.then(() => "OK", (e) => e.code);
const asRole = async (client, role, sql, params = []) => {
  await client.query("begin");
  try {
    await client.query(`set local role ${role}`);
    return await client.query(sql, params);
  } finally {
    await client.query("rollback");
  }
};

before(async () => { await rt.connect(); await owner.connect(); });
after(async () => { await rt.end(); await owner.end(); });

describe("S2-012 public payment surface reachability", () => {
  test("the runtime login can read the public payment page by token", async () => {
    // no role drop: exactly how publicOrder() used to call it
    assert.equal(await code(rt.query("select public.public_gateway_order($1)", ["0".repeat(32)])), "OK",
      "public_gateway_order must be executable by the runtime login itself");
    // `anon` must stay denied: Section 1 (R10-01) forbids a SECURITY DEFINER without
    // an identity, since it would run with the owner's RLS bypass.
    assert.equal((await owner.query(
      "select has_function_privilege('anon', p.oid, 'EXECUTE') ok from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='public_gateway_order'")).rows[0].ok, false,
      "the public page is served by the trusted runtime login, never anonymously");
    // the runtime login is not a member of anon either, so publicOrder() must never
    // `set local role anon` — that would fail with 42501 as well.
    assert.equal(await code(asRole(rt, "anon", "select 1")), "42501");
  });

  test("the token is still the only capability and the payload leaks nothing", async () => {
    const { rows } = await rt.query("select public.public_gateway_order($1) o", ["f".repeat(32)]);
    assert.equal(rows[0].o, null, "an unknown token returns no order");
    // the function's own definition must not carry provider credentials
    const def = (await owner.query(
      "select prosrc s from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='public_gateway_order'")).rows[0].s;
    for (const secret of ["api_key", "api_secret", "webhook_secret"]) {
      assert.equal(def.includes(secret), false, `public_gateway_order must not expose ${secret}`);
    }
  });

  test("gateway verification config is executable by the trusted paths only", async () => {
    // Section 3 F1: the login's own grant is GONE. It existed only for a pre-role read
    // of payment_gateways that getGatewaySecrets() used to make on the pool; that read
    // now runs inside withUser(), so nothing needs provider credentials before SET ROLE.
    // The worker role that actually settles money still reads it.
    assert.equal(await code(rt.query("select public.gateway_order_config($1)", ["pay000000-test"])), "42501");
    assert.equal(await code(asRole(rt, "settlement_service", "select public.gateway_order_config($1)", ["pay000000-test"])), "OK");
    // but never an application role: the result carries api_key/api_secret
    assert.equal(await code(asRole(rt, "authenticated", "select public.gateway_order_config($1)", ["pay000000-test"])), "42501");
    assert.equal(await code(asRole(rt, "anon", "select public.gateway_order_config($1)", ["pay000000-test"])), "42501");
  });

  test("the renewal sweep works through the cron route's exact role sequence", async () => {
    // S2-013: asPlatformAdmin() drops to maintenance_service to resolve the actor,
    // switches to the application role, then calls the sweep. Called in the
    // application role the sweep was denied, so it raised on every scheduled run.
    await rt.query("begin");
    try {
      await rt.query("set local role maintenance_service");
      const actor = (await rt.query("select public.platform_automation_actor() as user_id")).rows[0]?.user_id;
      assert.ok(actor, "the automation actor must resolve under the worker role");
      await rt.query("set local role authenticated");
      await rt.query("select set_config('request.jwt.claim.sub', $1, true)", [actor]);
      // the worker contract: reachable only as the worker role, with the actor claim
      await rt.query("set local role maintenance_service");
      const r = (await rt.query("select public.run_subscription_renewals() as r")).rows[0]?.r;
      assert.equal(typeof r, "object", "the sweep must execute, not raise 42501");
      assert.equal(r.failed, 0);
      await rt.query("select public.mark_lapsed_subscriptions_past_due()");
      // `authenticated` holds the grant by design (the platform-admin UI path), but
      // a caller without a platform-admin identity must be refused. The guard is
      // is_platform_admin(), not the ACL — assert the guard actually bites.
      await rt.query("set local role authenticated");
      await rt.query("select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000009ff', true)");
      await assert.rejects(rt.query("select public.run_subscription_renewals()"), /Platform administrator/i,
        "a non-admin must not be able to trigger the renewal sweep");
    } finally {
      await rt.query("rollback");
    }
  });

  test("the gateway audit log stays a service boundary, not an application capability", async () => {
    const row = await owner.query(
      "select has_function_privilege('authenticated', p.oid, 'EXECUTE') auth, has_function_privilege('anon', p.oid, 'EXECUTE') anon, has_function_privilege('settlement_service', p.oid, 'EXECUTE') svc from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='log_gateway_event'");
    assert.equal(row.rows[0].auth, false, "an application user must not be able to forge audit rows for any school");
    assert.equal(row.rows[0].anon, false);
    assert.equal(row.rows[0].svc, true, "the webhook's trusted path can still log");
  });
});
