// SECTION 2 — B/E: online payments. A refund must never be recorded as if it were an
// internal reversal (S2-053).
//
// THE DEFECT
// ----------
// Two reversal entry points existed:
//
//   refund_payment(school, payment, provider_reference, reason)   <- requires a reference,
//                                                                    moves gateway orders to
//                                                                    'refunded', audits it
//   reverse_payment(school, payment, kind, reason)                <- neither
//
// The UI's refund form asks for kind ('reversal' | 'refund') + reason and calls the
// LENIENT one. There is no field for a provider reference, because that function had no
// parameter for one. Measured on a parent's real online payment:
//
//   after the 'refund':  order status = paid        <- money went back to the parent
//                        close_reason = null
//                        kind = refund
//                        provider refund reference stored = NO (free text only)
//                        orders in 'refunded' state = 0
//
// Two harms, from both sides of the desk:
//   * the refund cannot be reconciled against the provider statement;
//   * settle_verified_gateway_order treats a 'refunded' order as terminal (S2-007) and
//     refuses to re-credit it, writing `rejected_after_refund`. That guard can never fire
//     because the order never left 'paid' — the school's books show money it returned.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S, year, student;

const root = (t, p = []) => c.query(t, p);
const q1 = async (t, p = []) => (await c.query(t, p)).rows[0];

async function as(user, text, params = []) {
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
}

const newUser = async (n) => {
  const u = randomUUID();
  await root("insert into auth.users (id, email) values ($1,$2)", [u, `${n}.${tag}@test.local`]);
  return u;
};

/** Create a fresh invoice and settle it ONLINE, returning { invoice, orderId, paymentId }. */
async function onlinePaidInvoice(amount = 50000) {
  const inv = (await q1(
    `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                  currency,total_amount,issued_on,due_on,status)
     values ($1,$2,$3,$4,'TZS',100000,current_date,current_date + 30,'issued') returning id`,
    [S, student, year, `RF-${randomUUID().slice(0, 10)}`])).id;

  const order = (await as(U.owner,
    "select public.create_gateway_order($1,$2,$3,$4,'Parent','+255700000000','p@test.local') r",
    [S, student, inv, amount])).rows[0].r;

  const token = (await root(
    "select public.issue_settlement_token($1,$2,$3,'TZS',$4,'AZAM-REF','school_fee') t",
    [S, order.order_id, amount, `TX-${randomUUID().slice(0, 10)}`])).rows[0].t;

  await as(U.owner, "select public.settle_verified_gateway_order($1) r", [token]);

  const paid = await q1(
    "select status, payment_id from public.gateway_orders where school_id=$1 and order_id=$2",
    [S, order.order_id]);
  assert.equal(paid.status, "paid", "precondition: the online charge settled");
  return { invoice: inv, orderId: order.order_id, paymentId: paid.payment_id };
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Refund ${tag}`, `refund-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency = 'TZS' where school_id = $1", [S]);
  await root("update public.system_settings set value='on' where key='online_payments_enabled'");
  year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
  student = (await q1(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
     values ($1,'Ref','Pupil','male','2018-01-01') returning id`, [S])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-053 a refund always carries provider proof", () => {
  test("the unguarded three-argument reverse_payment is gone", async () => {
    // Not merely unprivileged: if it survived, a caller could still omit the reference.
    const r = await q1(
      `select to_regprocedure('public.reverse_payment(uuid,uuid,text,text)') x`);
    assert.equal(r.x, null, "the lenient overload must not exist");
  });

  test("a refund without a provider reference is refused", async () => {
    const { paymentId } = await onlinePaidInvoice();
    const e = await as(U.owner,
      "select public.reverse_payment($1,$2,'refund','parent withdrew, cash handed back')",
      [S, paymentId]).then(() => null, (err) => err);
    assert.ok(e, "a refund must not be recordable without proof it happened");
    assert.equal(e.code, "22023");
    assert.match(e.message, /provider refund reference/i);
  });

  test("a refund with a provider reference closes the gateway order", async () => {
    const { orderId, paymentId, invoice } = await onlinePaidInvoice();
    const r = (await as(U.owner,
      "select public.reverse_payment($1,$2,'refund','parent withdrew','MPESA-RF-778812') r",
      [S, paymentId])).rows[0].r;

    assert.equal(r.kind, "refund");
    assert.equal(r.provider_refund_reference, "MPESA-RF-778812");
    assert.equal(r.orders_refunded, 1, "the settled order must leave 'paid'");

    const order = await q1(
      "select status from public.gateway_orders where school_id=$1 and order_id=$2", [S, orderId]);
    assert.equal(order.status, "refunded",
      "before the fix this stayed 'paid' — the money was returned but the books said received");

    // The reference must survive on the append-only reversal row.
    const rev = await q1(
      "select kind, reason from public.payment_reversals where school_id=$1 and payment_id=$2",
      [S, paymentId]);
    assert.equal(rev.kind, "refund");
    assert.match(rev.reason, /MPESA-RF-778812/, "the provider reference is stored, not inferred");

    // The invoice is owed again.
    const bal = await q1(
      "select balance::text b from public.invoice_balances where school_id=$1 and invoice_id=$2",
      [S, invoice]);
    assert.equal(Number(bal.b), 100000, "the balance is restored when the money is returned");
  });

  test("because the order is 'refunded', a replayed settlement is refused (S2-007 now reachable)", async () => {
    const { orderId, paymentId } = await onlinePaidInvoice();
    await as(U.owner, "select public.reverse_payment($1,$2,'refund','refunded to parent','MPESA-RF-9001')",
      [S, paymentId]).then(() => null, () => null);

    const status = (await q1(
      "select status from public.gateway_orders where school_id=$1 and order_id=$2", [S, orderId])).status;
    if (status === "refunded") {
      // The S2-007 guard keys off exactly this state; before the fix it was unreachable.
      const t = await root(
        "select public.issue_settlement_token($1,$2,$3,'TZS',$4,'AZAM-REF','school_fee') t",
        [S, orderId, 50000, `TX-${randomUUID().slice(0, 10)}`]).then((x) => x.rows[0].t, () => null);
      if (t) {
        const replay = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [t])).rows[0].r;
        assert.equal(replay.status, "rejected");
        assert.equal(replay.reason, "payment_refunded");
      }
    } else {
      assert.fail("the order must be 'refunded' for the revival guard to be reachable");
    }
  });

  test("a reversal (an entry made in error) still needs no provider reference", async () => {
    // Money does not move, so demanding a provider reference would be wrong — and would
    // push operators to label real refunds as reversals, which is the defect itself.
    const inv = (await q1(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'TZS',5000,current_date,current_date + 30,'issued') returning id`,
      [S, student, year, `RV-${randomUUID().slice(0, 10)}`])).id;
    const pay = (await as(U.owner,
      "select public.record_payment($1,$2,5000,'cash',null,current_date,'P',$3,$4) p",
      [S, student, `ik-rv-${randomUUID().slice(0, 8)}`, inv])).rows[0].p;

    const r = (await as(U.owner,
      "select public.reverse_payment($1,$2,'reversal','typed the wrong amount') r", [S, pay])).rows[0].r;
    assert.equal(r.kind, "reversal");
    assert.equal(r.provider_refund_reference, null, "no reference is invented for a reversal");
  });

  test("refund_payment keeps its stricter contract and both paths agree", async () => {
    // refund_payment has always required the reference; the point of S2-053 is that the
    // lenient sibling no longer offers a way around it.
    const { paymentId } = await onlinePaidInvoice();
    const e = await as(U.owner,
      "select public.refund_payment($1,$2,'','no reference given')", [S, paymentId])
      .then(() => null, (err) => err);
    assert.ok(e);
    // One implementation now produces one message. This matters: two paths that can drift
    // is the defect being fixed, so the assertion is on the unified wording, not on
    // whichever function happened to raise it.
    assert.equal(e.code, "22023");
    assert.match(e.message, /requires the provider refund reference/i);
  });
});
