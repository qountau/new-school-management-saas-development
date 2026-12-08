// SECTION 2 — payments and financial integrity regressions.
// Covers the defects found in the Section 2 audit so they cannot come back:
//   S2-001  a genuine charge that cannot be credited to an invoice is preserved
//           in unmatched_payments instead of being destroyed
//   S2-002  an idempotency key reused on a DIFFERENT invoice is rejected
//   S2-004  the school webhook secret does not fall back to the cron secret
//   S2-005  webhook bodies are size-checked in bytes, not UTF-16 code units
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, term, st, cls, invoiceId, secondInvoiceId;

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
const root = (t, p = []) => c.query(t, p);
// The whole suite runs inside one transaction, so a statement that raises would
// abort every later test. Use this to prove that something is REFUSED.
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

async function asSettlement(text, params = []) {
  await c.query("savepoint s");
  try {
    await c.query("set local role settlement_service");
    const r = await c.query(text, params);
    await c.query("release savepoint s");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint s");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
// sync_gateway_order is a definer core invoked internally by
// settle_verified_gateway_order; no application role holds EXECUTE on it. To test
// its logic we run it on the owner connection with an identity claim, which is the
// same effective context as the internal call.
async function asCore(user, text, params = []) {
  await c.query("savepoint core");
  try {
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    const r = await c.query(text, params);
    await c.query("release savepoint core");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint core");
    throw e;
  } finally {
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}
const verifiedSettle = async (orderId, amount, transid) => {
  const tok = (await asSettlement(
    "select public.issue_settlement_token($1,$2,$3,$4,$5,$6,'school_fee') t",
    [S, orderId, amount, "TZS", transid, transid])).rows[0].t;
  return (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [tok])).rows[0].r;
};
// A fresh, unpaid invoice so one case cannot consume another's balance.
const freshInvoiceFor = async (pupil, amount) => {
  // Each case gets its own academic year so term numbering can never collide.
  const sfx = id().slice(0, 6);
  const y = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,$2,'2026-01-01','2026-12-31',false) returning id",
    [S, `Y-${sfx}`])).rows[0].id;
  const t = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2026-01-05','2026-04-01') returning id",
    [S, y])).rows[0].id;
  const fs = (await as(U.owner, "insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,$3) returning id",
    [S, y, `inv-${tag}-${sfx}`])).rows[0].id;
  const cat = (await root("select id from public.fee_categories where school_id=$1 limit 1", [S])).rows[0].id;
  await as(U.owner, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,is_compulsory,billing_cycle,effective_from) values ($1,$2,$3,$4,true,'one_time','2020-01-01')", [S, fs, cat, String(amount)]);
  // the student must be enrolled in that year before it can be billed
  const klass = (await root("select id from public.classes where school_id=$1 limit 1", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, pupil, y, klass]);
  await as(U.owner, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date)", [S, fs, t, pupil, "2026-02-01", 1, 30, "2026-02-01"]);
  const row = (await root("select id from public.invoices where school_id=$1 and student_id=$2 and status='issued' and fee_structure_id=$3", [S, pupil, fs])).rows[0];
  if (!row) throw new Error("fixture: invoice was not generated");
  return row.id;
};
// A pupil of its own, already enrolled in the fixture year. Cases below count orders
// and payments by amount, so sharing one pupil across cases makes them collide.
const newPupil = async (n) => {
  await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,$2,'Test','male','2018-05-05')", [S, n]);
  const p = (await root("select id from public.students where school_id=$1 and first_name=$2 order by id desc limit 1", [S, n])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, p, year, cls]);
  return p;
};
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Money ${tag}`, `money-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);
  year = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  term = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2026-01-05','2026-04-01') returning id", [S, year])).rows[0].id;
  cls = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).rows[0].id;
  const cat = (await as(U.owner, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).rows[0].id;
  const fs = (await as(U.owner, "insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,'Std 1') returning id", [S, year])).rows[0].id;
  await as(U.owner, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,is_compulsory,billing_cycle,effective_from) values ($1,$2,$3,100000,true,'term','2020-01-01')", [S, fs, cat]);
  st = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Money','Integrity','female','2018-05-05') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, st, year, cls]);
  // Two REAL invoices: the idempotency-key defect needs a second one.
  const y2 = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2027','2027-01-01','2027-12-31',false) returning id", [S])).rows[0].id;
  const t2 = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T2',1,'2027-01-05','2027-04-01') returning id", [S, y2])).rows[0].id;
  const fs2 = (await as(U.owner, "insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,'Std 1 2027') returning id", [S, y2])).rows[0].id;
  await as(U.owner, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,is_compulsory,billing_cycle,effective_from) values ($1,$2,$3,80000,true,'term','2020-01-01')", [S, fs2, cat]);
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, st, y2, cls]);
  await as(U.owner, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date)", [S, fs, term, st, "2026-02-01", 1, 30, "2026-02-01"]);
  await as(U.owner, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date)", [S, fs2, t2, st, "2027-01-05", 1, 30, "2027-01-05"]);
  const invs = (await root("select id, total_amount::text a from public.invoices where school_id=$1 and status='issued' order by total_amount desc", [S])).rows;
  invoiceId = invs[0].id;
  secondInvoiceId = invs[1].id;
  await root("update public.system_settings set value='on' where key='online_payments_enabled'");
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-001 over-payment is preserved, never destroyed", () => {
  test("a charge arriving on an already-settled invoice becomes an unmatched review row", async () => {
    const inv = await freshInvoiceFor(st, 100000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255700000000',null) o", [S, st, inv, 100000])).rows[0].o;
    // The parent also pays cash at the office: the invoice is settled while the order is still open.
    // Target the invoice explicitly: without p_invoice the cash would be spread
    // over the student's other open invoices and this invoice would stay unpaid.
    await as(U.owner, "select public.record_payment($1,$2,100000,'cash',$3,current_date,'Office',$4,$5)", [S, st, `RC-${tag}-cash`, `k-${tag}-cash`, inv]);
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv])).b, "0.00");

    const r = await verifiedSettle(order.order_id, 100000, `TID${id().slice(0, 8)}`);
    assert.equal(r.status, "unmatched", "the genuine second charge must be held for review");
    assert.equal(r.reason, "over_payment");
    const um = await q1("select status, reason, amount::text a from public.unmatched_payments where school_id=$1 and order_id=$2", [S, order.order_id]);
    assert.deepEqual([um.status, um.reason, um.a], ["pending_review", "over_payment", "100000.00"]);
    // Exactly ONE payment exists; the second charge never silently inflated it.
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).n, 1);
    const o = await q1("select status, close_reason from public.gateway_orders where order_id=$1", [order.order_id]);
    assert.equal(o.status, "paid");
    assert.match(o.close_reason, /over_payment/);
  });

  test("S2-015 a charge that only PARTLY fits an invoice settles the fit and holds the rest", async () => {
    // The partial-capacity branch: v_remaining > 0 but < the charge. The order was
    // created for the full balance; a cash payment at the office then reduced the
    // balance, so the arriving gateway charge only partly fits.
    const inv = await freshInvoiceFor(st, 100000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255700000000',null) o",
      [S, st, inv, 100000])).rows[0].o;
    await as(U.owner, "select public.record_payment($1,$2,60000,'cash',$3,current_date,'Office',$4,$5)",
      [S, st, `RC-${tag}-partial`, `k-${tag}-partial`, inv]);
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv])).b, "40000.00");

    // The settle may raise, so capture the outcome instead of aborting the suite.
    let r, raised = null;
    try { r = await verifiedSettle(order.order_id, 100000, `TID${id().slice(0, 8)}`); }
    catch (e) { raised = e.message.split("\n")[0]; }

    // The invariant, stated so it holds whatever policy is chosen: the gateway
    // charge (100000) must be fully accounted for, every shilling credited to THIS
    // invoice must be real, and the balance may never go negative. Before the fix
    // the charge vanished: no credit, no review row, order stuck on 'pending'.
    const bal = await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv]);
    const creditedToInvoice = await q1(
      "select coalesce(sum(a.amount),0)::text a from public.payment_allocations a where a.school_id=$1 and a.invoice_id=$2",
      [S, inv]);
    const gatewayCredit = await q1(
      `select coalesce(sum(a.amount),0)::text a from public.payment_allocations a
         join public.payments p on p.id = a.payment_id
        where a.school_id=$1 and a.invoice_id=$2 and p.method='mobile_money'`, [S, inv]);
    const um = await q1(
      "select coalesce(sum(amount),0)::text a, count(*)::int n from public.unmatched_payments where school_id=$1 and order_id=$2",
      [S, order.order_id]);
    const o = await q1("select status from public.gateway_orders where order_id=$1", [order.order_id]);
    console.log(`   [S2-015] settle=${raised ? "RAISED " + raised : JSON.stringify(r)}`
      + ` credited_to_invoice=${creditedToInvoice.a} of_which_gateway=${gatewayCredit.a}`
      + ` held_for_review=${um.a} balance=${bal.b} order=${o.status}`);

    assert.equal(Number(bal.b) >= 0, true, "balance can never go negative");
    assert.equal(raised, null, "a genuine charge must never raise");
    assert.equal(o.status, "paid", "the order must reflect that the provider confirmed the money");
    // the charge is split, not lost: credited + held == what was received
    assert.equal(Number(gatewayCredit.a) + Number(um.a), 100000,
      `the 100000 charge must be split between the invoice (${gatewayCredit.a}) and review (${um.a})`);
    // and the invoice is fully settled by cash 60000 + gateway 40000
    assert.equal(Number(creditedToInvoice.a), 100000, "invoice is settled by 60 000 cash + 40 000 gateway");
    assert.equal(bal.b, "0.00");
  });

  test("the review queue accepts the over_payment reason", async () => {
    const def = (await q1("select pg_get_constraintdef(oid) d from pg_constraint where conname='unmatched_payments_reason_check'")).d;
    assert.match(def, /over_payment/);
    assert.match(def, /duplicate_payment/);
    // the original vocabulary still works
    assert.match(def, /late_after_closure/);
    assert.match(def, /invoice_not_open/);
  });
});

describe("S2-001 order creation cannot produce two competing open orders", () => {
  test("an identical request returns the SAME order instead of minting a second one", async () => {
    const inv = await freshInvoiceFor(st, 20000);
    const a = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000001',null) o", [S, st, inv, 5000])).rows[0].o;
    const b = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000001',null) o", [S, st, inv, 5000])).rows[0].o;
    assert.equal(b.order_id, a.order_id);
    assert.equal(b.reused, true);
    const live = await q1("select count(*)::int n from public.gateway_orders where school_id=$1 and invoice_id=$2 and status in ('pending','processing')", [S, inv]);
    assert.ok(live.n <= 1, "at most one open online order per invoice");
  });

  test("a different amount still returns the open order, and never expires it (S2-C2-01)", async () => {
    const rp = await newPupil("Reuse");
    const inv = await freshInvoiceFor(rp, 30000);
    const a = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000002',null) o", [S, rp, inv, 7000])).rows[0].o;
    const b = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000002',null) o", [S, rp, inv, 9000])).rows[0].o;

    // Owner decision: ONE payment link per debt. The second call is answered with the
    // order that is already open, whatever amount it asked for.
    assert.equal(b.order_id, a.order_id, "the open order is returned, not replaced");
    assert.equal(b.reused, true);
    assert.equal(b.scope, "invoice");
    assert.equal(b.amount, "7000.00", "the caller is told the amount of the order it got");
    assert.equal(b.requested_amount, "9000", "requested_amount echoes what was asked for");
    assert.equal(b.different_amount, true);

    // Nothing was expired behind the payer's back, so an old link keeps working.
    const old = await q1("select status, close_reason from public.gateway_orders where order_id=$1", [a.order_id]);
    assert.equal(old.status, "pending");
    assert.equal(old.close_reason, null);
    assert.equal((await q1("select count(*)::int n from public.gateway_events where order_id=$1 and kind='cancel'", [a.order_id])).n, 0);
    assert.equal((await q1("select count(*)::int n from public.gateway_orders where school_id=$1 and invoice_id=$2 and status in ('pending','processing')", [S, inv])).n, 1);

    // A real charge against that link still settles the invoice.
    const r = await verifiedSettle(a.order_id, 7000, `TID${id().slice(0, 8)}`);
    assert.notEqual(r.status, "unmatched");
    // and with the invoice settled, a new checkout is no longer blocked by the old order
    const after = await q1("select status from public.gateway_orders where order_id=$1", [a.order_id]);
    assert.equal(after.status, "paid");
  });

  test("a whole-pupil link does not stack on top of an invoice link (S2-C2-01)", async () => {
    // Measured before the fix: an invoice link for 30 000 and a whole-pupil link for
    // 50 000 were both live against 50 000 of debt.
    // A pupil of its own: other suites count this fixture pupil's orders by amount.
    const p2 = await newPupil("Stack");
    const inv = await freshInvoiceFor(p2, 50000);
    const invOrder = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000003',null) o", [S, p2, inv, 30000])).rows[0].o;
    const pupilOrder = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000003',null) o", [S, p2, null, 50000])).rows[0].o;

    assert.equal(pupilOrder.order_id, invOrder.order_id, "the open invoice link is a valid link for the same money");
    assert.equal(pupilOrder.reused, true);
    assert.equal(pupilOrder.scope, "pupil");
    assert.equal(pupilOrder.amount, "30000.00");

    const live = await q1("select count(*)::int n, coalesce(sum(amount),0)::text total from public.gateway_orders where school_id=$1 and student_id=$2 and status in ('pending','processing')", [S, p2]);
    assert.equal(live.n, 1, "one open checkout for the pupil");
    assert.equal(live.total, "30000.00", "never more than the debt outstanding");

    // The reverse direction, on a second pupil of its own (the first already has a
    // live checkout, so it would answer with that one): a whole-pupil link open first
    // is accepted as the link for a later per-invoice request.
    const p3 = await newPupil("StackSecond");
    const inv2 = await freshInvoiceFor(p3, 12000);
    const whole = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000004',null) o", [S, p3, null, 12000])).rows[0].o;
    const perInv = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000004',null) o", [S, p3, inv2, 12000])).rows[0].o;
    assert.equal(perInv.order_id, whole.order_id);
    assert.equal(perInv.scope, "pupil");
  });
});

describe("S2-006 online order amounts are whole currency units only", () => {
  test("fractional, zero, negative and over-balance amounts never mint an order", async () => {
    const inv = await freshInvoiceFor(st, 9000);
    const create = (amount) => as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000010',null)", [S, st, inv, amount]);
    for (const bad of [0, -5000, 0.005]) {
      await assert.rejects(create(bad), /positive with at most 2 decimals|whole number/i);
    }
    // AzamPay's MNO checkout needs whole units; refusing here beats a 500 at checkout.
    await assert.rejects(create(0.01), /whole number of currency units/i);
    await assert.rejects(create(9000.01), /whole number of currency units/i);
    assert.equal((await q1("select count(*)::int n from public.gateway_orders where school_id=$1 and invoice_id=$2", [S, inv])).n, 0);
    // positive control: a whole-unit amount still works
    const ok = await create(9000);
    assert.ok(ok.rows[0].create_gateway_order.order_id);
  });
});

describe("S2-002 an idempotency key cannot be reused on a different invoice", () => {
  test("the same key on a second invoice is rejected, and the first invoice keeps its allocation", async () => {
    const key = `idem-${tag}`;
    const inv2 = await freshInvoiceFor(st, 15000);
    const inv3 = await freshInvoiceFor(st, 15000);
    const p1 = (await as(U.owner, "select public.record_payment($1,$2,15000,'cash',$3,current_date,'Office',$4,$5) p", [S, st, `RC-${tag}-i1`, key, inv2])).rows[0].p;
    const before = await q1("select count(*)::int n from public.payment_allocations where school_id=$1 and payment_id=$2", [S, p1]);
    // Same key, same student, same amount, but a DIFFERENT invoice: this used to
    // return the first payment id while the second invoice was never credited.
    await assert.rejects(
      as(U.owner, "select public.record_payment($1,$2,15000,'cash',$3,current_date,'Office',$4,$5)", [S, st, `RC-${tag}-i2`, key, inv3]),
      /Idempotency key/i,
    );
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv3])).b, "15000.00",
      "the second invoice must not be credited by a replayed key");
    assert.equal((await q1("select count(*)::int n from public.payment_allocations where school_id=$1 and payment_id=$2", [S, p1])).n, before.n);
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1 and idempotency_key=$2", [S, key])).n, 1);
  });

  test("replaying the SAME payment is still idempotent (positive control)", async () => {
    const key = `idem-ok-${tag}`;
    const target = await freshInvoiceFor(st, 4000);
    const a = (await as(U.owner, "select public.record_payment($1,$2,4000,'cash',$3,current_date,'Office',$4,$5) p", [S, st, `RC-${tag}-ok`, key, target])).rows[0].p;
    const b = (await as(U.owner, "select public.record_payment($1,$2,4000,'cash',$3,current_date,'Office',$4,$5) p", [S, st, `RC-${tag}-ok`, key, target])).rows[0].p;
    assert.equal(b, a, "an identical replay returns the original payment");
    assert.equal((await q1("select count(*)::int n from public.payment_allocations where school_id=$1 and payment_id=$2", [S, a])).n, 1);
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [target])).b, "0.00");
  });
});

describe("S2-007 a refunded online payment is never reported as paid", () => {
  test("refund requires the provider reference and a reason, then closes the order", async () => {
    const inv = await freshInvoiceFor(st, 12000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000020',null) o", [S, st, inv, 12000])).rows[0].o;
    const settled = await verifiedSettle(order.order_id, 12000, `TID${id().slice(0, 8)}`);
    assert.equal(settled.status, "paid");

    // the provider refund reference is mandatory: money leaving the account must be traceable
    await assert.rejects(as(U.owner, "select public.refund_payment($1,$2,'','Parent asked')", [S, settled.payment_id]),
      /provider refund reference/i);
    await assert.rejects(as(U.owner, "select public.refund_payment($1,$2,'AZRF-1','no')", [S, settled.payment_id]),
      /reason of at least 5/i);

    const r = (await as(U.owner, "select public.refund_payment($1,$2,'AZRF-9001','Parent requested a refund') r",
      [S, settled.payment_id])).rows[0].r;
    assert.deepEqual([r.payment_status, r.orders_refunded, r.provider_refund_reference], ["reversed", 1, "AZRF-9001"]);

    // the order no longer reports 'paid' anywhere, including the public page
    assert.equal((await q1("select status from public.gateway_orders where order_id=$1", [order.order_id])).status, "refunded");
    assert.equal((await q1("select public.public_gateway_order($1)->>'status' s", [order.public_token])).s, "refunded");
    assert.equal((await q1("select status from public.payments where id=$1", [settled.payment_id])).status, "reversed");
    // the invoice is owed again
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv])).b, "12000.00");
    // audit trail keeps the provider reference
    const audit = await q1("select metadata from public.audit_logs where school_id=$1 and action='payments.refunded' and entity_id=$2", [S, settled.payment_id]);
    assert.equal(audit.metadata.provider_refund_reference, "AZRF-9001");
    const rev = await q1("select kind, reason from public.payment_reversals where payment_id=$1", [settled.payment_id]);
    assert.equal(rev.kind, "refund");
    assert.match(rev.reason, /AZRF-9001/);
  });

  test("a refunded order cannot be settled again (no false success)", async () => {
    const inv = await freshInvoiceFor(st, 6000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000021',null) o", [S, st, inv, 6000])).rows[0].o;
    const settled = await verifiedSettle(order.order_id, 6000, `TID${id().slice(0, 8)}`);
    await as(U.owner, "select public.refund_payment($1,$2,'AZRF-9002','Duplicate charge refunded')", [S, settled.payment_id]);
    const again = await verifiedSettle(order.order_id, 6000, `TID${id().slice(0, 8)}`);
    // An explicit refusal, never "paid" — a caller must not be able to think it settled.
    assert.equal(again.status, "rejected");
    assert.deepEqual([again.reason, again.terminal], ["payment_refunded", true]);
    // the attempt is durably recorded (returned, not raised, so the row commits)
    assert.equal((await q1("select count(*)::int n from public.gateway_events where order_id=$1 and result='rejected_after_refund'", [order.order_id])).n, 1);
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1 and status='confirmed' and student_id=$2 and amount=6000", [S, st])).n, 0);
  });

  test("only finance.approve_refund holders may refund", async () => {
    const plain = await newUser("plain");
    await assert.rejects(as(plain, "select public.refund_payment($1,$2,'AZRF-1','attempting a refund')", [S, id()]),
      /Permission denied/);
  });
});

describe("S2-010 the settlement core cannot resurrect a refunded order", () => {
  test("sync_gateway_order refuses a refunded order and records the refusal", async () => {
    // a pupil of its own: the count below is by amount, and the fixture pupil is
    // shared with the other cases in this file.
    const gwPupil = await newPupil("Core");
    const inv = await freshInvoiceFor(gwPupil, 9000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000030',null) o", [S, gwPupil, inv, 9000])).rows[0].o;
    const settled = await verifiedSettle(order.order_id, 9000, `TID${id().slice(0, 8)}`);
    assert.equal(settled.status, "paid");
    await as(U.owner, "select public.refund_payment($1,$2,'AZRF-7710','Parent requested refund')", [S, settled.payment_id]);
    assert.equal((await q1("select status from public.gateway_orders where order_id=$1", [order.order_id])).status, "refunded");

    // The allocation core used to flip the order back to 'paid' here.
    const r = (await asCore(U.owner, "select public.sync_gateway_order($1,$2,'paid',$3,$4,9000,'B',null) r",
      [S, order.order_id, `REFX${tag}`, `TIDX${tag}`])).rows[0].r;
    assert.equal(r.status, "rejected");
    assert.deepEqual([r.reason, r.terminal], ["payment_refunded", true]);

    // the order, the payment and the parent's page all still report the refund
    assert.equal((await q1("select status from public.gateway_orders where order_id=$1", [order.order_id])).status, "refunded");
    assert.equal((await q1("select public.public_gateway_order($1)->>'status' s", [order.public_token])).s, "refunded");
    assert.equal((await q1("select status from public.payments where id=$1", [settled.payment_id])).status, "reversed");
    // no second payment was produced
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1 and student_id=$2 and amount=9000", [S, gwPupil])).n, 1);
    // the refusal is durably recorded
    assert.equal((await q1("select count(*)::int n from public.gateway_events where order_id=$1 and result='rejected_after_refund'", [order.order_id])).n, 1);
    // and application roles still have no direct handle on this core
    const grants = await q1("select has_function_privilege('authenticated', 'public.sync_gateway_order(uuid,text,text,text,text,numeric,text,text,numeric)', 'execute') a, has_function_privilege('anon', 'public.sync_gateway_order(uuid,text,text,text,text,numeric,text,text,numeric)', 'execute') b");
    assert.deepEqual([grants.a, grants.b], [false, false]);
  });

  test("a normal pending order still settles, and replays idempotently (positive control)", async () => {
    const inv = await freshInvoiceFor(st, 7000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000031',null) o", [S, st, inv, 7000])).rows[0].o;
    // The tokenised path is the only way a gateway payment may be recorded; the
    // 'gwo:' provenance trigger rejects anything else (verified separately below).
    const r = await verifiedSettle(order.order_id, 7000, `TIDO${tag}`);
    assert.equal(r.status, "paid");
    assert.ok(r.payment_id);
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv])).b, "0.00");
    // an idempotent replay of a PAID order still returns the same payment, unchanged
    const again = await verifiedSettle(order.order_id, 7000, `TIDO${tag}`);
    assert.equal(again.payment_id, r.payment_id);
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1 and student_id=$2 and amount=7000", [S, st])).n, 1);
    // and the core still short-circuits a PAID order rather than writing again
    const core = (await asCore(U.owner, "select public.sync_gateway_order($1,$2,'paid',$3,$4,7000,'B',null) r",
      [S, order.order_id, `REFO${tag}`, `TIDO${tag}`])).rows[0].r;
    assert.equal(core.payment_id, r.payment_id);
  });

  test("a gateway payment cannot be forged without a consumed settlement token", async () => {
    // Protects the S2-010 fix from being bypassed: 'gwo:' provenance is required.
    const inv = await freshInvoiceFor(st, 5000);
    const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'B','+255700000032',null) o", [S, st, inv, 5000])).rows[0].o;
    await assert.rejects(
      asCore(U.owner, "select public.sync_gateway_order($1,$2,'paid',$3,$4,5000,'B',null) r",
        [S, order.order_id, `FORGE${tag}`, `TIDF${tag}`]),
      /Unknown gateway settlement/,
    );
    assert.equal((await q1("select status from public.gateway_orders where order_id=$1", [order.order_id])).status, "pending");
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1 and student_id=$2 and amount=5000", [S, st])).n, 0);
  });
});

describe("S2-011 concurrent renewals cannot bill a school twice", () => {
  // The worker deduplicated with a read-then-insert guard, so two overlapping
  // runs both passed the check and both inserted. The end-to-end two-connection
  // reproduction lives in .cache/s2-renewal-race.mjs (it needs committed
  // fixtures, which this suite deliberately does not use — everything here is
  // rolled back). These tests pin the invariant that closes the window and the
  // idempotent behaviour that keeps the worker's counters honest.
  const mkSchool = async (label) => {
    const owner = await newUser(`r${label}`);
    const s2 = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
      [owner, `Renew ${label} ${tag}`, `renew-${label}-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
    await as(U.platform, "select public.platform_change_plan($1,'standard','monthly','renewal fixture')", [s2]);
    return s2;
  };

  test("the database refuses a second live invoice for the same plan and period", async () => {
    const s2 = await mkSchool("uniq");
    const first = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null) i", [s2])).rows[0].i;
    // A concurrent worker that got past the read-then-insert guard would land here.
    await assert.rejects(
      rootRefused(`insert into public.platform_subscription_invoices
              (school_id, invoice_number, plan_key, billing_cycle, plan_name, unit_price, subtotal, total_amount,
               period_start, period_end, due_on, is_renewal)
            values ($1, 'PSI-DUPE-${tag}', 'standard', 'monthly', 'Standard', 25000, 25000, 25000,
                    current_date, current_date+29, current_date, true)`, [s2]),
      (e) => e.code === "23505", "the unique index must reject the duplicate");
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_invoices where school_id=$1 and status<>'void'", [s2])).n, 1);
    // Re-running the worker is a no-op, not a second invoice and not a failure spike.
    await root("update public.school_subscriptions set renews_on=current_date+2, status='active' where school_id=$1", [s2]);
    const a = (await as(U.platform, "select public.run_subscription_renewals() r")).rows[0].r;
    const b = (await as(U.platform, "select public.run_subscription_renewals() r")).rows[0].r;
    for (const r of [a, b]) assert.equal(r.failed, 0, "no spurious failures");
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_invoices where school_id=$1 and is_renewal", [s2])).n, 1,
      "one renewal invoice for the period, no matter how often the job runs");
    assert.ok(first);
  });

  test("create_platform_invoice is idempotent for the same period, and still bills a new one", async () => {
    const s2 = await mkSchool("idem");
    const first = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null) i", [s2])).rows[0].i;
    const again = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null) i", [s2])).rows[0].i;
    assert.equal(again, first, "the same period returns the existing invoice");
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_invoices where school_id=$1", [s2])).n, 1);
    // positive control: the NEXT period is still billable, at the plan's price
    const next = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date+30,current_date+59,true,false,null) i", [s2])).rows[0].i;
    assert.notEqual(next, first);
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_invoices where school_id=$1", [s2])).n, 2);
    assert.equal((await q1("select total_amount::text a from public.platform_subscription_invoices where id=$1", [next])).a,
      (await q1("select price_monthly::text p from public.subscription_plans where key='standard'")).p);
  });

  test("a voided invoice does not block a corrected invoice for the same period", async () => {
    const s2 = await mkSchool("void");
    const first = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null) i", [s2])).rows[0].i;
    await root("update public.platform_subscription_invoices set status='void', void_reason='Issued in error' where id=$1", [first]);
    const replacement = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null) i", [s2])).rows[0].i;
    assert.notEqual(replacement, first, "a void invoice must not permanently block the period");
  });

  test("only a platform admin can mint a platform invoice", async () => {
    const s2 = await mkSchool("perm");
    const outsider = await newUser("outsider");
    await assert.rejects(
      as(outsider, "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null)", [s2]),
      /Platform administrator/i);
  });
});

describe("S2-004/S2-005 webhook route hardening", () => {
  const schoolRoute = readFileSync("src/app/api/payments/azampay/webhook/route.ts", "utf8");
  const platformRoute = readFileSync("src/app/api/payments/platform/webhook/route.ts", "utf8");

  test("the school webhook secret does not fall back to CRON_SECRET", () => {
    assert.match(schoolRoute, /process\.env\.SCHOOL_WEBHOOK_SECRET\b/);
    assert.doesNotMatch(schoolRoute, /SCHOOL_WEBHOOK_SECRET\s*\?\?\s*process\.env\.CRON_SECRET/,
      "a cron secret must never authorise a provider-facing boundary");
    assert.match(schoolRoute, /status: 503/, "an unconfigured secret must fail closed");
  });

  test("body size limits are measured in bytes on both webhooks", () => {
    for (const src of [schoolRoute, platformRoute]) {
      assert.match(src, /Buffer\.byteLength\(rawText, "utf8"\) > MAX_BODY_BYTES/);
    }
  });
});

// Scenario E — refunds/reversals. Verified while auditing area E: reversing a
// payment flips its status, and `invoice_balances` sums allocations only where
// `p.status = 'confirmed'`, so the invoice's balance comes back and it can be
// paid again. That is the correct behaviour, but nothing pinned the SECOND half
// -- that a reversed invoice is genuinely re-payable. If the balance sum ever
// stopped filtering on payment status (or `record_payment` started counting raw
// allocations), a refunded invoice would silently become unpayable, or worse,
// appear still-paid. Both directions are asserted here.
describe("S2 area E: a reversed payment restores the balance and the invoice is re-payable", () => {
  test("balance goes 0 -> full -> 0 and a second payment is accepted", async () => {
    const inv = await freshInvoiceFor(st, 25000);
    const payWith = async (suffix) => (await as(U.owner,
      `select public.record_payment($1,$2,25000,'cash','',current_date,'Payer',$3,$4) id`,
      [S, st, `rev-${tag}-${suffix}`, inv])).rows[0].id;

    const first = await payWith("a");
    assert.equal(Number((await root("select balance b from public.invoice_balances where invoice_id=$1", [inv])).rows[0].b), 0,
      "the invoice is settled by the first payment");
    assert.equal((await root("select payment_status s from public.invoice_balances where invoice_id=$1", [inv])).rows[0].s, "paid");

    await as(U.owner, "select public.reverse_payment($1,$2,'refund','parent requested a refund','TEST-RF-0002')", [S, first]);
    const after = (await root("select balance b, payment_status s from public.invoice_balances where invoice_id=$1", [inv])).rows[0];
    assert.equal(Number(after.b), 25000, "a reversed payment no longer counts toward the invoice");
    // 'unpaid' or 'overdue' depending on the fixture's due date — what matters is
    // that it is no longer 'paid'.
    assert.ok(["unpaid", "overdue"].includes(after.s), `the invoice is unpaid again (got ${after.s})`);
    assert.equal((await root("select count(*)::int n from public.payment_allocations where payment_id=$1", [first])).rows[0].n, 1,
      "the allocation is retained for the audit trail — it is excluded by payment status, not deleted");

    // The second half: the invoice must be payable again.
    const second = await payWith("b");
    assert.notEqual(second, first);
    assert.equal(Number((await root("select balance b from public.invoice_balances where invoice_id=$1", [inv])).rows[0].b), 0,
      "the replacement payment settles the invoice");
    assert.equal((await root("select count(*)::int n from public.payment_allocations where invoice_id=$1", [inv])).rows[0].n, 2,
      "both allocations exist; only the confirmed one counts");
  });
});

// S2-031 — the S2-001 split meets the reversal path (areas B x E).
//
// S2-001 preserves a charge the invoice cannot absorb by parking the remainder in
// `unmatched_payments`. S2-025 established that reversing a payment restores the
// balance. The two meet here, and the invariant is easy to break in either
// direction if someone later "simplifies" either side:
//
//   A parked surplus must never become claimable after its payment is refunded,
//   because that would credit the school for money it has given back.
//
// Verified reachable through the real gateway path: the order is created at the
// full balance, the balance then shrinks (a waiver), and settlement credits what
// remains and parks the rest. Two independent guards stop the re-claim -- the
// resolution requires a `confirmed` payment of the SAME amount as the parked
// evidence, and `record_payment` will not allocate past the outstanding balance.
describe("S2-031: a refunded payment's parked surplus can never be re-credited", () => {
  test("waiver after ordering, refund after settling: surplus stays unreachable", async () => {
    const inv = await freshInvoiceFor(st, 100000);
    const order = (await as(U.owner,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255700000000','b@t.local') r",
      [S, st, inv, 100000])).rows[0].r;

    // The balance shrinks AFTER the order exists, so settlement can only absorb part.
    await as(U.owner, "select public.adjust_invoice($1,$2,'waiver','decrease',40000,'hardship waiver')", [S, inv]);

    const tokenRow = (await asSettlement(
      "select public.issue_settlement_token($1,$2,$3,'TZS',$4,'REF','school_fee') t",
      [S, order.order_id, 100000, `TX-${randomUUID().slice(0, 10)}`])).rows[0].t;
    const settled = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [tokenRow])).rows[0].r;
    assert.equal(settled.status, "paid", "the charge settles");

    // Scope to THIS invoice: the shared fixture has earlier payments on other invoices.
    const payment = (await root(
      `select p.id, p.amount::text a, p.status from public.payments p
        where p.school_id=$1 and p.status='confirmed'
          and exists (select 1 from public.payment_allocations a where a.payment_id=p.id and a.invoice_id=$2)`,
      [S, inv])).rows[0];
    assert.equal(payment.a, "100000.00", "the parent really paid 100000");

    // S2-001: only what the invoice could absorb is allocated; the rest is parked.
    const allocated = (await root(
      `select coalesce(sum(pa.amount),0)::text a from public.payment_allocations pa
        where pa.payment_id=$1 and pa.invoice_id=$2`, [payment.id, inv])).rows[0].a;
    assert.equal(allocated, "60000.00", "the invoice absorbed 60000 (100000 - 40000 waiver)");

    const parked = (await root(
      "select id, status, amount::text a from public.unmatched_payments where school_id=$1 and invoice_id=$2", [S, inv])).rows[0];
    assert.equal(parked.a, "40000.00", "the surplus is preserved for review, not lost");
    assert.equal(parked.status, "pending_review");

    // Now the parent disputes the charge and it is refunded.
    await as(U.owner, "select public.reverse_payment($1,$2,'refund','disputed charge','TEST-RF-0003')", [S, payment.id]);
    assert.equal(Number((await root(
      "select balance b from public.invoice_balances where invoice_id=$1", [inv])).rows[0].b), 60000,
      "the reversal restores exactly what had been allocated");

    // The invariant: the parked surplus must not be claimable now.
    await assert.rejects(
      as(U.owner, "select public.resolve_unmatched_payment($1,'applied','claim the surplus',null) r", [parked.id]),
      /confirmed payment|verified provider evidence/i,
      "a surplus whose payment was refunded cannot be applied");

    // Nor by paying the remaining balance and pointing at THAT payment: the parked
    // amount no longer matches the evidence, so it is refused on amount grounds.
    const replacement = (await as(U.owner,
      `select public.record_payment($1,$2,60000,'cash','',current_date,'Payer',$3,$4) id`,
      [S, st, `rep-${tag}`, inv])).rows[0].id;
    await assert.rejects(
      as(U.owner, "select public.resolve_unmatched_payment($1,'applied','try again',$2) r", [parked.id, replacement]),
      /does not match verified provider evidence/i,
      "the parked evidence names 40000, so a 60000 payment cannot claim it");

    // And a same-amount payment cannot even be recorded: the balance is now zero.
    await assert.rejects(
      as(U.owner, `select public.record_payment($1,$2,40000,'cash','',current_date,'Payer',$3,$4) id`,
        [S, st, `dup-${tag}`, inv]),
      /exceeds the outstanding balance/i,
      "the allocation cap stops the remaining route");

    assert.equal((await root(
      "select status from public.unmatched_payments where id=$1", [parked.id])).rows[0].status,
      "pending_review", "the surplus remains for a human decision, never auto-credited");
  });
});
