/**
 * Section 4, cycle 11 — finding C11-01 (Medium): a platform-checkout capability token answered
 * forever.
 *
 * The browser keeps `shuledesk:platform-order:<schoolId>` in localStorage so a pending
 * mobile-money payment survives a reload, and keeps it for an `expired` order on purpose so a
 * late payment still finds its order. POST /api/payments/platform/poll-status is
 * unauthenticated — the token IS the credential.
 *
 * MEASURED before the fix: an order closed two hours earlier still returned
 * {"status":"expired","school_id":…,"invoice_number":"PSI-…","amount":"50000.00"}, and nothing
 * bounded how long that stayed true. A shared device therefore kept the previous user's school
 * id, invoice number and amount after logout, with no way to clear them by signing out.
 *
 * Fix: the read is bounded to 24 hours after the order closes — long enough for a late payment
 * (one reconciliation cycle) to be found and matched. Outside that window the token is a 404.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);

const root = new pg.Client({ connectionString: DB });
let tenant;
const q = (sql, p) => root.query(sql, p);
async function as(user, sql, params = []) {
  await tenant.query("begin");
  try {
    await tenant.query("set local role authenticated");
    await tenant.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const r = await tenant.query(sql, params);
    await tenant.query("commit");
    return r;
  } catch (e) {
    await tenant.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await tenant.query("reset role").catch(() => undefined);
    await tenant.query("select set_config('request.jwt.claim.sub','',true)").catch(() => undefined);
  }
}

const U = {};
let A, invoiceId;
const token = (n) => `tok_${n}${randomUUID().replace(/-/g, "").slice(0, 30)}`;

/** Create an order on this school with a chosen status and closure age. */
async function order(suffix, status, closedHoursAgo) {
  const t = token(suffix);
  await q(`insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, provider, status, initiated_by, window_ends_at, closed_at, close_reason)
    values ($1,$2,$3,$4,50000,'TZS','azampay',$5,$6, now() - make_interval(hours => $7), now() - make_interval(hours => $7), 'closed')`,
    [A, invoiceId, `sub271203-${randomUUID().replace(/-/g, "").slice(0, 12)}`, t, status, U.owner, closedHoursAgo]);
  return t;
}
const read = async (t) => (await q("select public.public_platform_order($1) as o", [t])).rows[0].o;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const k of ["platform", "owner"]) {
    U[k] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[k], `c11-${k}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.owner, `C11 ${tag}`, `c11-${tag}`, "primary"])).rows[0].s;

  invoiceId = (await q(`insert into public.platform_subscription_invoices
    (school_id, invoice_number, plan_key, billing_cycle, plan_name, unit_price, quantity, subtotal, total_amount, currency, period_start, period_end, status, issued_on, due_on)
    values ($1,$2,'standard','monthly','Standard',50000,1,50000,50000,'TZS',current_date,current_date+30,'issued',current_date,current_date+7)
    returning id`, [A, `PSI-${randomUUID().slice(0, 8)}`])).rows[0].id;
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

test("C11-1 a live order answers its capability read", async () => {
  const t = token("live");
  await q(`insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, provider, status, initiated_by, window_ends_at)
    values ($1,$2,$3,$4,50000,'TZS','azampay','pending',$5, now() + interval '30 minutes')`,
    [A, invoiceId, `sub271203-${randomUUID().replace(/-/g, "").slice(0, 12)}`, t, U.owner]);
  const o = await read(t);
  assert.equal(o.status, "pending");
  assert.equal(o.amount, "50000.00");
  assert.ok(o.school_id);
});

test("C11-2 a late payment can still be found: closed 2 hours ago still answers", async () => {
  // This is the behaviour the exception exists for. Removing it would break late-payment
  // matching, so the test guards the window from the other side too.
  const t = await order("fresh", "expired", 2);
  const o = await read(t);
  assert.ok(o, "an order closed 2 hours ago stopped answering; late payments would be orphaned");
  assert.equal(o.status, "expired");
});

test("C11-3 past the recovery window the token answers nothing", async () => {
  const t = await order("stale", "expired", 25);
  assert.equal(await read(t), null, "a token closed 25 hours ago still disclosed the previous user's school");
});

test("C11-4 a culled token cannot be used to poll the provider either", async () => {
  // poll-status looks the order up through this same function, so the bound closes the write
  // path as well: an unauthenticated caller cannot drive reconciliation for another school.
  const t = await order("stale-poll", "paid", 30);
  assert.equal(await read(t), null);
});

test("C11-5 the window is symmetric for paid orders", async () => {
  const recent = await order("paid-fresh", "paid", 3);
  assert.ok(await read(recent), "a receipt issued 3 hours ago became unreadable");
  const old = await order("paid-old", "paid", 40);
  assert.equal(await read(old), null);
});

test("C11-6 an unknown or malformed token is still nothing", async () => {
  assert.equal(await read("tok_" + "0".repeat(40)), null);
  assert.equal(await read(""), null);
});
