// Section 3 F1 — BEHAVIOURAL regression test for the platform order lookup.
//
// This suite loads the real module the payment pages and the provider webhook use,
// with the pool pointed at the ACTUAL runtime login (a NOINHERIT login whose
// provisioned contract is zero direct table grants). No test double is involved:
// the same code path that runs in production runs here.
//
// MEASURED BEFORE THE FIX (fresh database, freshly provisioned login):
//   getPlatformOrderView(<valid token>)  -> 42501
//     "permission denied for table platform_checkout_orders"
//   getPlatformOrderByReference(<order>) -> 42501
// so the public status page, the browser poll, the poll-status route and the
// provider's webhook lookup all failed on every correctly provisioned deployment.
//
// The order itself is seeded by the platform admin on a separate privileged
// connection, because creating a checkout is not part of the read path under test.
import "dotenv/config";
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
if (!runtimeUrl) throw new Error("RUNTIME_DATABASE_URL is required (npm run db:provision-runtime)");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

// Point the shared pool at the runtime login BEFORE the payment module is imported.
process.env.DATABASE_URL = runtimeUrl;

const admin = new pg.Client({ connectionString: process.env.DATABASE_URL_OWNER ?? process.env.DATABASE_URL_UNPOOLED ?? "postgres://postgres@127.0.0.1:55432/s23verify" });
const { getPlatformOrderView, getPlatformOrderByReference, publicOrderJson, TOKEN_FORMAT } =
  await import("../../src/lib/payments/platform-order-view.ts");

const tag = randomUUID().slice(0, 8);
let orderId, publicToken, invoiceId, schoolId, ownerId;
const asUser = async (client, userId, sql, params = []) => {
  await client.query("begin");
  try {
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [userId]);
    return await client.query(sql, params);
  } finally {
    await client.query("commit");
  }
};

before(async () => {
  await admin.connect();
  await admin.query("update public.system_settings set value = 'on' where key = 'platform_payments_enabled'");
  await admin.query("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");
  const platform = (await admin.query("insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`f1.platform.${tag}@t.local`])).rows[0].id;
  const owner = (await admin.query("insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`f1.owner.${tag}@t.local`])).rows[0].id;
  ownerId = owner;
  await admin.query("insert into public.platform_admins (user_id) values ($1)", [platform]);
  const mk = (sql, params) => asUser(admin, platform, sql, params);
  schoolId = (await mk("select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [owner, `F1 ${tag}`, `f1-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  const change = (await mk("select public.platform_change_plan($1,'standard','quarterly','F1 seed') r", [schoolId])).rows[0].r;
  invoiceId = change.invoice_id;
  const chk = (await asUser(admin, owner, "select * from public.create_platform_checkout($1,$2,$3)", [schoolId, invoiceId, "Airtel"])).rows[0];
  orderId = chk.order_id;
  publicToken = chk.public_token;
});


/**
 * Teardown for the committed seed.
 *
 * `schools` may never lose its last active owner (23514) and is referenced by
 * RESTRICT from school_memberships, so a school row cannot be deleted at all. The
 * order and its invoice are therefore cancelled/closed and the school is moved to
 * `closed`, which is outside every worker's live query. Without this the pending
 * order was picked up by tests/db/runtime-role-contract.test.mjs, which asserts
 * `claim_platform_orders_for_reconciliation(1,1,...) = []` -- measured, then fixed
 * here rather than by relaxing that contract.
 */
after(async () => {
  // These rows are COMMITTED (the pool is a different connection and must see the
  // order), so they are removed explicitly. A leftover pending platform order is
  // visible to the settlement worker's claim and made
  // tests/db/runtime-role-contract.test.mjs fail when the whole suite ran in one
  // process — measured, then fixed here rather than by relaxing that contract.
  for (const sql of [
    // next_check_at must be cleared as well: a cancelled order with a due
    // next_check_at stays eligible for the reconciliation claim.
    "update public.platform_checkout_orders set status='cancelled', next_check_at=null where order_id=$1",
    "delete from public.payment_gateways where school_id=$1",
    "update public.platform_subscription_invoices set status='void' where id=$1",
    "update public.schools set status='closed' where id=$1",
  ]) await admin.query(sql, [sql.includes("order_id") ? orderId : sql.includes("invoices") ? invoiceId : schoolId]).catch(() => undefined);
  await admin.query("update public.system_settings set value = 'off' where key = 'platform_payments_enabled'").catch(() => undefined);
  await admin.query("update public.system_settings set value = 'off' where key = 'self_service_school_registration'").catch(() => undefined);
  await admin.end();
  const { pool } = await import("../../src/db/index.ts");
  await pool.end().catch(() => undefined);
});

describe("Section 3 F1 platform order lookup over the runtime login", () => {
  test("the public status read works as the runtime login (no SET ROLE, no raw table grant)", async () => {
    assert.ok(TOKEN_FORMAT.test(publicToken), "sanity: the seeded token is well formed");
    const view = await getPlatformOrderView(publicToken);
    assert.ok(view, "the order is found by its capability token");
    assert.equal(view.order_id, orderId);
    assert.equal(view.status, "pending");
    assert.equal(view.invoice_id, invoiceId);
  });

  test("the provider webhook lookup works as the runtime login", async () => {
    const ref = await getPlatformOrderByReference(orderId);
    assert.ok(ref, "the webhook can resolve the order it was told about");
    assert.equal(ref.school_id, schoolId, "the webhook needs the owning school to reconcile");
    assert.equal(ref.status, "pending");
  });

  test("the public JSON projection still hides internal identifiers", async () => {
    const view = await getPlatformOrderView(publicToken);
    const json = publicOrderJson(view);
    for (const forbidden of ["school_id", "invoice_id", "gateway_transid"]) {
      assert.equal(forbidden in json, false, `the public page must not receive ${forbidden}`);
    }
    assert.equal(json.order_id, orderId);
  });

  test("an unknown or malformed token yields null, not an error", async () => {
    assert.equal(await getPlatformOrderView("0".repeat(32)), null);
    assert.equal(await getPlatformOrderView("not-a-token"), null, "the format check still short-circuits");
    assert.equal(await getPlatformOrderByReference("sub000000-0000-4000-8000-000000000000"), null);
  });

  test("F1 second instance: gateway secrets are read as the signed-in user, not on the pool", async () => {
    // The same defect shape: getGatewaySecrets() read payment_gateways on the raw pool.
    // MEASURED: as the runtime login that is 42501, so the "collect payment" action
    // failed for every school. It now runs inside withUser() and relies on the RLS
    // policy `has_permission(school_id,'settings.manage')`.
    const { getGatewaySecrets } = await import("../../src/lib/payments/gateway.ts");
    const { pool } = await import("../../src/db/index.ts");
    await assert.rejects(
      () => pool.query("select school_id from public.payment_gateways limit 1"),
      (e) => e.code === "42501",
      "precondition: the pool (runtime login) still has no table grant",
    );
    // With a session user the read is decided by RLS, not by the connection: the owner
    // may see the school's gateway row, and a stranger sees nothing at all.
    const own = await getGatewaySecrets(ownerId, schoolId);
    assert.equal(own, null, "no gateway configured yet -> null, but NOT an exception");
    await admin.query(
      `insert into public.payment_gateways
         (school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active, updated_by)
       values ($1,'azampay','https://sandbox.azampay.example','vendor-id','key-0001','secret-0001','whsec-0001',false,$2)`,
      [schoolId, ownerId],
    );
    const configured = await getGatewaySecrets(ownerId, schoolId);
    assert.ok(configured, "the school owner reads through RLS");
    assert.equal(configured.school_id, schoolId);
    const stranger = await getGatewaySecrets((await admin.query(
      "insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`f1.stranger.${tag}@t.local`],
    )).rows[0].id, schoolId);
    assert.equal(stranger, null, "a user with no membership gets no credentials");
  });

  test("the module no longer selects from the table directly", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/payments/platform-order-view.ts", "utf8");
    assert.doesNotMatch(src, /from public\.platform_checkout_orders/,
      "F1: a raw table read here fails with 42501 on every provisioned database");
    assert.match(src, /public\.public_platform_order\(/);
    assert.match(src, /public\.platform_order_by_reference\(/);
  });
});
