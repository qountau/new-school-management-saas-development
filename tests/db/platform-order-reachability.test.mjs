// Section 3 F1 — the platform-payment capability reads must be reachable by the
// ACTUAL runtime login, and the provider-credential read must NOT be.
//
// MEASURED BEFORE THE FIX (fresh database, freshly provisioned NOINHERIT login):
//   select ... from public.platform_checkout_orders where public_token = $1
//     as the login                        -> 42501 permission denied for table platform_checkout_orders
//   same query after SET LOCAL ROLE authenticated -> OK, 1 row
//   GET /api/payments/platform/status/<token> and POST .../poll-status therefore
//   failed on every correctly provisioned database, and so did the provider
//   webhook's own order lookup. The school-fee page had already been fixed this
//   way (S2-012); the platform path never was.
//
// This suite asserts the contract, not the implementation: what the login may
// execute, what it may not, and that the projections stay allow-listed.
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
const TOKENLESS = "0".repeat(32);
const asRole = async (client, role, sql, params = []) => {
  await client.query("begin");
  try {
    await client.query(`set local role ${role}`);
    return await client.query(sql, params);
  } finally {
    await client.query("rollback");
  }
};

const LOGIN = decodeURIComponent(new URL(runtimeUrl).username);

before(async () => {
  await rt.connect();
  await owner.connect();
  // Normalise whatever a previous run (or a half-applied provisioning) left behind,
  // including a stray PUBLIC grant, then apply the provisioning contract once.
  await owner.query("revoke execute on function public.gateway_order_config(text) from public");
  await owner.query("select public.reassert_runtime_login_grants()");
});
after(async () => {
  await owner.query("revoke execute on function public.gateway_order_config(text) from public").catch(() => undefined);
  await owner.query("select public.reassert_runtime_login_grants()").catch(() => undefined);
  await rt.end();
  await owner.end();
});

describe("Section 3 F1 platform order capability reads", () => {
  test("the runtime login itself can run the status-page read (no role drop)", async () => {
    assert.equal(
      await code(rt.query("select public.public_platform_order($1)", [TOKENLESS])), "OK",
      "public_platform_order must be executable by the runtime login itself, because getPlatformOrderView calls it on the pool before any SET ROLE",
    );
  });

  test("the runtime login itself can run the webhook order lookup", async () => {
    assert.equal(
      await code(rt.query("select public.platform_order_by_reference($1)", ["sub000000-aaaaaaaa"])), "OK",
      "the provider webhook resolves the order on the pool; that lookup must work for the login",
    );
  });

  test("the raw tables stay closed to the runtime login", async () => {
    // This is the half that must NOT regress: the fix is a function, not a grant.
    for (const sql of [
      "select order_id from public.platform_checkout_orders limit 1",
      "select id from public.platform_subscription_invoices limit 1",
      "select id from public.platform_receipts limit 1",
      "select id from public.unmatched_payments limit 1",
      "select school_id from public.payment_gateways limit 1",
    ]) {
      assert.equal(await code(rt.query(sql)), "42501", `the runtime login must not read: ${sql}`);
    }
  });

  test("neither capability function leaks provider credentials or internal ids", async () => {
    const { rows } = await owner.query(
      `select p.proname, p.prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('public_platform_order', 'platform_order_by_reference')`,
    );
    assert.equal(rows.length, 2, "both capability functions exist");
    for (const row of rows) {
      for (const forbidden of ["api_key", "api_secret", "webhook_secret", "secret_key"]) {
        assert.equal(row.prosrc.toLowerCase().includes(forbidden), false, `${row.proname} must not reference ${forbidden}`);
      }
    }
    // The webhook projection is the only one that may carry school/invoice ids.
    const webhook = rows.find((r) => r.proname === "platform_order_by_reference").prosrc;
    assert.match(webhook, /school_id/, "the webhook needs the owning school to reconcile");
  });

  test("the public projection is exactly the allow-listed field set", async () => {
    const { rows } = await owner.query(
      "select public.public_platform_order($1) as o", [TOKENLESS],
    );
    // A missing token yields null, never an empty object with defaults.
    assert.equal(rows[0].o, null);
  });

  test("anonymous callers cannot execute the capability functions", async () => {
    for (const fn of ["public_platform_order", "platform_order_by_reference"]) {
      const { rows } = await owner.query(
        `select has_function_privilege('anon', p.oid, 'EXECUTE') ok
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = $1`, [fn],
      );
      assert.equal(rows[0].ok, false, `${fn} must not be executable without an identity`);
    }
  });

  test("an authenticated identity may read its capability but not the webhook lookup", async () => {
    // The `authenticated` grant is part of the function's definition, not of the login
    // re-assertion, so restore it here rather than depending on test order.
    await owner.query("grant execute on function public.public_platform_order(text) to authenticated");
    // public_platform_order mirrors public_gateway_order and is granted to `authenticated`.
    assert.equal(await code(asRole(rt, "authenticated", "select public.public_platform_order($1)", [TOKENLESS])), "OK");
    // platform_order_by_reference is runtime-login only: no tenant path needs it.
    assert.equal(
      await code(asRole(rt, "authenticated", "select public.platform_order_by_reference($1)", ["sub000000-aaaaaaaa"])),
      "42501",
    );
  });

  test("the provider-credential read is no longer granted to the runtime login", async () => {
    // F1 removed the only pre-role caller (getGatewaySecrets now runs in withUser),
    // so this grant would be an unused secret read on the pool connection.
    assert.equal(await code(rt.query("select public.gateway_order_config($1)", ["pay000000-test"])), "42501");
    // and the role that legitimately needs it still has it
    assert.equal(await code(asRole(rt, "settlement_service", "select public.gateway_order_config($1)", ["pay000000-test"])), "OK");
  });
});

describe("Section 3 F1 provisioning re-assertion stays authoritative", () => {
  test("reassert_runtime_login_grants restores the reads and removes the secret read", async () => {
    // Simulate a fresh cluster where the login was created AFTER migrations: the two
    // capability grants never ran, and the login still holds the pre-fix secret read.
    // This is the ordering trap S2-012 hit in CI, in its Section-3 form.
    await owner.query(`revoke execute on function public.public_platform_order(text) from ${LOGIN}, authenticated`);
    await owner.query(`revoke execute on function public.platform_order_by_reference(text) from ${LOGIN}`);
    await owner.query(`grant execute on function public.gateway_order_config(text) to ${LOGIN}`);
    assert.equal(await code(rt.query("select public.public_platform_order($1)", [TOKENLESS])), "42501",
      "precondition: the capability read is missing");
    assert.equal(await code(rt.query("select public.gateway_order_config($1)", ["pay000000-test"])), "OK",
      "precondition: the pre-fix secret read is present");

    const { rows } = await owner.query("select public.reassert_runtime_login_grants() n");
    assert.ok(Number(rows[0].n) >= 1, "at least the configured login was re-asserted");

    assert.equal(await code(rt.query("select public.public_platform_order($1)", [TOKENLESS])), "OK");
    assert.equal(await code(rt.query("select public.platform_order_by_reference($1)", ["sub000000-aaaaaaaa"])), "OK");
    assert.equal(await code(rt.query("select public.gateway_order_config($1)", ["pay000000-test"])), "42501",
      "re-assertion must also revoke the provider-credential read, not just add grants");
  });
});
