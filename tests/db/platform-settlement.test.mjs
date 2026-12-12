// Platform settlement contract, late-payment policy (P1-8), renewal cycles (P1-6),
// invoice numbering (P1-7) and the reconciliation queue (P1-5).
// Run with: tsx --test tests/db/platform-settlement.test.mjs
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { nextCheckDelaySeconds } from "../../src/lib/payments/platform-reconcile-core.ts";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let A, B, invA;          // schools A, B ; A's open invoice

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
async function asSettlement(text, params = []) {
  await c.query("savepoint t");
  try {
    await c.query("set local role settlement_service");
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
let n = 0;
const root = async (text, params = []) => {
  const sp = `r${++n}`;
  await c.query(`savepoint ${sp}`);
  try { const r = await c.query(text, params); await c.query(`release savepoint ${sp}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${sp}`); throw e; }
};
const q1 = async (t, p) => (await root(t, p)).rows[0];
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));
const newUser = async (name) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${name}.${tag}@test.local`]);
  return uid;
};
const school = async (owner, label) => (await as(U.platform,
  "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
  [owner, `${label} ${tag}`, `${label.toLowerCase()}-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
const mkInvoice = async (sch, startOffset, cycle = "monthly") => (await as(U.platform,
  "select public.create_platform_invoice($1,'standard',$2,current_date + $3::int, public.platform_period_end(current_date + $3::int, $2)) i",
  [sch, cycle, startOffset])).rows[0].i;
const checkout = async (user, sch, inv, provider = "Airtel") =>
  (await as(user, "select * from public.create_platform_checkout($1,$2,$3)", [sch, inv, provider])).rows[0];
const token = async (sch, order, amount, currency = "TZS", tx = "TX-" + id().slice(0, 8), domain = "platform_subscription") =>
  (await asSettlement("select public.issue_settlement_token($1,$2,$3,$4,$5,$6,$7) t", [sch, order, amount, currency, tx, "REF-" + tx, domain])).rows[0].t;
const settle = (tok) => as(U.platform, "select public.settle_verified_platform_order($1) r", [tok]);

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const x of ["platform", "ownerA", "ownerB", "plain"]) U[x] = await newUser(x);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  await root("update public.system_settings set value='on' where key='platform_payments_enabled'");
  A = await school(U.ownerA, "Alpha");
  B = await school(U.ownerB, "Beta");
  const ch = (await as(U.platform, "select public.platform_change_plan($1,'standard','quarterly','Upgrade for test') r", [A])).rows[0].r;
  invA = ch.invoice_id;
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("settlement token contract", () => {
  let ord;
  before(async () => { ord = await checkout(U.ownerA, A, invA); });
  test("settlement_service can issue; the token carries currency + domain; authenticated cannot issue", async () => {
    const t = await token(A, ord.order_id, "71250");
    const row = await q1("select consumed, domain, verified_currency, verified_amount::text a from public.settlement_verifications where token=$1", [t]);
    assert.deepEqual([row.consumed, row.domain, row.verified_currency, row.a], [false, "platform_subscription", "TZS", "71250.00"]);
    await denied(as(U.ownerA, "select public.issue_settlement_token($1,$2,71250,'TZS','x','y','platform_subscription')", [A, ord.order_id]), /permission denied/i);
    await denied(as(U.platform, "select public.issue_settlement_token($1,$2,71250,'TZS','x','y','platform_subscription')", [A, ord.order_id]), /permission denied/i);
  });
  test("direct table access to tokens is closed for every application role", async () => {
    await denied(as(U.platform, "select * from public.settlement_verifications"), /permission denied/i);
    await denied(asSettlement("select * from public.settlement_verifications"), /permission denied/i);
  });
  test("domain binding: a platform order cannot be tokenised as school_fee and vice versa", async () => {
    await denied(asSettlement("select public.issue_settlement_token($1,$2,71250,'TZS','x','y','school_fee')", [A, ord.order_id]), /violates check|does not exist in domain/);
    await denied(token(A, "sub260101-doesnotexist", "71250"), /does not exist in domain/);
  });
  test("order validation at issue time: school, amount and currency must match the order", async () => {
    await denied(token(B, ord.order_id, "71250"), /does not belong to this school/);
    await denied(token(A, ord.order_id, "71249.99"), /amount does not match/);
    await denied(token(A, ord.order_id, "71250", "USD"), /currency does not match/);
    await denied(token(A, ord.order_id, "71250", "tz"), /currency is required/);
    await denied(asSettlement("select public.issue_settlement_token($1,$2,71250,'TZS',null,null,'platform_subscription')", [A, ord.order_id]), /transaction identifier/);
  });
  test("expired and reused tokens are rejected (atomic single use)", async () => {
    const t1 = await token(A, ord.order_id, "71250");
    await root("update public.settlement_verifications set expires_at = now() - interval '1 minute' where token=$1", [t1]);
    await denied(settle(t1), /Invalid or expired settlement token/);
    const t2 = await token(A, ord.order_id, "71250");
    await root("update public.settlement_verifications set consumed=true, consumed_at=now() where token=$1", [t2]);
    await denied(settle(t2), /Invalid or expired settlement token/);
  });
  test("a platform token is useless for the school-fee settlement function", async () => {
    const t = await token(A, ord.order_id, "71250");
    await denied(as(U.platform, "select public.settle_verified_gateway_order($1)", [t]), /Invalid or expired settlement token/);
  });
});

describe("verified settlement: payment, receipt, invoice, renewal with the chosen cycle", () => {
  test("pays the quarterly invoice; renews from period_end + 1; keeps the quarterly cycle", async () => {
    const ord = (await q1("select order_id from public.platform_checkout_orders where invoice_id=$1 and status='pending'", [invA]));
    const r = (await settle(await token(A, ord.order_id, "71250"))).rows[0].r;
    assert.equal(r.status, "paid");
    const inv = await q1("select status, period_end::text pe, billing_cycle from public.platform_subscription_invoices where id=$1", [invA]);
    assert.deepEqual([inv.status, inv.billing_cycle], ["paid", "quarterly"]);
    const sub = await q1("select renews_on::text r, billing_cycle, status from public.school_subscriptions where school_id=$1", [A]);
    assert.equal(sub.billing_cycle, "quarterly");
    assert.equal(sub.status, "active");
    assert.equal(sub.r, (await q1("select ($1::date + 1)::text d", [inv.pe])).d);
    assert.equal((await q1("select count(*)::int n from public.platform_receipts where payment_id=$1", [r.payment_id])).n, 1);
    // never touches school-fee tables
    assert.equal((await q1("select count(*)::int n from public.payments where school_id=$1", [A])).n, 0);
  });
  // The replay test below proves the SAME token cannot settle twice. The remaining
  // route a double-charge could take is a SECOND order on an invoice that is already
  // paid. Three independent barriers exist; this pins all three, because a future
  // edit could remove any one and the others would still leave a hole:
  //   1. create_platform_checkout refuses a non-'issued' invoice
  //   2. _platform_apply_payment refuses a non-'issued' invoice (status guard)
  //   3. settle_verified_platform_order parks a charge on a closed invoice as
  //      `invoice_not_open` for review instead of applying or discarding it
  test("an already-paid platform invoice cannot be paid a second time", async () => {
    const paidInvoice = await q1(
      "select total_amount::text a, currency, status from public.platform_subscription_invoices where id=$1", [invA]);
    assert.equal(paidInvoice.status, "paid", "precondition: the invoice is already paid");

    const paymentsBefore = (await q1(
      "select count(*)::int n from public.platform_subscription_payments where invoice_id=$1", [invA])).n;
    const receiptsBefore = (await q1(
      "select count(*)::int n from public.platform_receipts where school_id=$1", [A])).n;

    // Barrier 1: no second checkout can even be opened against a paid invoice.
    await assert.rejects(
      as(U.ownerA, "select * from public.create_platform_checkout($1,$2,'Airtel')", [A, invA]),
      /Invoice not found/i,
      "checkout refuses an invoice that is no longer open");

    // Barrier 2: even the internal apply function refuses it directly.
    await assert.rejects(
      root(`select public._platform_apply_payment($1,$2,'pay-forced',$3,$4,'REF','TX',$5,$6)`,
        [A, invA, paidInvoice.a, paidInvoice.currency, U.platform, `forced-${invA}`]),
      /not open/i,
      "_platform_apply_payment refuses a non-open invoice");

    assert.equal((await q1(
      "select count(*)::int n from public.platform_subscription_payments where invoice_id=$1", [invA])).n,
      paymentsBefore, "no second payment row exists");
    assert.equal((await q1(
      "select count(*)::int n from public.platform_receipts where school_id=$1", [A])).n,
      receiptsBefore, "no second receipt exists");
  });

  test("a charge arriving against a closed invoice is parked for review, never applied", async () => {
    // Barrier 3, exercised through the public settlement path. Build a school with an
    // invoice that gets voided while a checkout is still open: the provider can still
    // take the money, so the charge must land in the review queue rather than vanish.
    const sch = await school(U.ownerB, "ClosedInv");
    const iv = await mkInvoice(sch, 5, "monthly");
    const o = await checkout(U.ownerB, sch, iv);
    await root("update public.platform_subscription_invoices set status='void', void_reason='probe' where id=$1", [iv]);

    const ordAmt = (await q1(
      "select amount::text a, currency from public.platform_checkout_orders where order_id=$1", [o.order_id]));
    const paymentsBefore = (await q1(
      "select count(*)::int n from public.platform_subscription_payments where invoice_id=$1", [iv])).n;
    const r = (await settle(await token(sch, o.order_id, ordAmt.a, ordAmt.currency))).rows[0].r;

    assert.equal(r.status, "unmatched", "the charge is parked, not applied");
    assert.equal(r.reason, "invoice_not_open");
    assert.equal((await q1(
      "select count(*)::int n from public.platform_subscription_payments where invoice_id=$1", [iv])).n,
      paymentsBefore, "no payment was created for a closed invoice");
    assert.equal((await q1(
      "select count(*)::int n from public.unmatched_payments where invoice_id=$1 and status='pending_review'", [iv])).n,
      1, "the money is preserved in the review queue");
  });

  test("replaying a verified settlement is idempotent", async () => {
    const ord = await q1("select order_id from public.platform_checkout_orders where invoice_id=$1 and status='paid'", [invA]);
    const r = (await settle(await token(A, ord.order_id, "71250"))).rows[0].r;
    assert.equal(r.already_settled, true);
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_payments where invoice_id=$1", [invA])).n, 1);
  });
});

describe("P1-8 late-payment policy: a late success is queued for review, never auto-settled, never discarded", () => {
  let inv, ord;
  before(async () => {
    inv = await mkInvoice(B, 0, "monthly");
    ord = await checkout(U.ownerB, B, inv);
    await root("update public.platform_checkout_orders set status='cancelled', closed_at=now(), close_reason='staff-cancelled' where order_id=$1", [ord.order_id]);
  });
  test("settling a cancelled order records an unmatched payment; invoice, order and subscription are untouched", async () => {
    const r = (await settle(await token(B, ord.order_id, "25000", "TZS", "LATE-1"))).rows[0].r;
    assert.equal(r.status, "unmatched");
    assert.equal(r.policy, "late_payment_review");
    assert.equal((await q1("select status from public.platform_checkout_orders where order_id=$1", [ord.order_id])).status, "cancelled");
    assert.equal((await q1("select status from public.platform_subscription_invoices where id=$1", [inv])).status, "issued");
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_payments where invoice_id=$1", [inv])).n, 0);
    const u = await q1("select status, reason, amount::text a, currency from public.unmatched_payments where order_id=$1", [ord.order_id]);
    assert.deepEqual([u.status, u.reason, u.a, u.currency], ["pending_review", "late_after_closure", "25000.00", "TZS"]);
  });
  test("a repeated late notification does not create a second review row", async () => {
    await settle(await token(B, ord.order_id, "25000", "TZS", "LATE-1"));
    const u = await q1("select count(*)::int n, max(seen_count)::int s from public.unmatched_payments where order_id=$1", [ord.order_id]);
    assert.deepEqual([u.n, u.s], [1, 2]);
  });
  test("database invariant: a closed order can never become paid (or re-open)", async () => {
    await denied(root("update public.platform_checkout_orders set status='paid' where order_id=$1", [ord.order_id]), /cannot become paid/);
    await denied(root("update public.platform_checkout_orders set status='pending' where order_id=$1", [ord.order_id]), /cannot become pending/);
  });
  test("members cannot write order, payment or receipt tables directly", async () => {
    await denied(as(U.ownerB, "update public.platform_checkout_orders set status='paid' where school_id=$1", [B]), /permission denied/i);
    await denied(as(U.ownerB, "insert into public.platform_subscription_payments (school_id,invoice_id,amount,currency,method,idempotency_key) values ($1,$2,25000,'TZS','manual','forged-key-1')", [B, inv]), /permission denied/i);
  });
  test("visibility: the school's settings manager and platform admin see the review row; others do not", async () => {
    assert.equal((await as(U.ownerB, "select count(*)::int n from public.unmatched_payments where order_id=$1", [ord.order_id])).rows[0].n, 1);
    assert.equal((await as(U.platform, "select count(*)::int n from public.unmatched_payments where order_id=$1", [ord.order_id])).rows[0].n, 1);
    assert.equal((await as(U.ownerA, "select count(*)::int n from public.unmatched_payments where order_id=$1", [ord.order_id])).rows[0].n, 0);
    assert.equal((await as(U.plain, "select count(*)::int n from public.unmatched_payments where order_id=$1", [ord.order_id])).rows[0].n, 0);
  });
  test("resolution: only a platform admin applies it; applying pays the invoice and renews once", async () => {
    const u = await q1("select id from public.unmatched_payments where order_id=$1", [ord.order_id]);
    await denied(as(U.ownerB, "select public.apply_unmatched_platform_payment($1,'owner trying to self-apply')", [u.id]), /Platform administrator/);
    await denied(as(U.platform, "select public.apply_unmatched_platform_payment($1,'no')", [u.id]), /at least 5/);
    const r = (await as(U.platform, "select public.apply_unmatched_platform_payment($1,'Verified with provider statement') r", [u.id])).rows[0].r;
    assert.equal(r.status, "applied");
    assert.equal((await q1("select status from public.platform_subscription_invoices where id=$1", [inv])).status, "paid");
    assert.equal((await q1("select status from public.unmatched_payments where id=$1", [u.id])).status, "applied");
    assert.equal((await q1("select count(*)::int n from public.platform_receipts r join public.platform_subscription_payments p on p.id=r.payment_id where p.invoice_id=$1", [inv])).n, 1);
    await denied(as(U.platform, "select public.apply_unmatched_platform_payment($1,'applying twice')", [u.id]), /Already resolved/);
  });
  test("an unmatched payment whose invoice is no longer open can only be refunded/dismissed", async () => {
    const inv2 = await mkInvoice(B, 40, "monthly");
    const o2 = await checkout(U.ownerB, B, inv2);
    await root("update public.platform_checkout_orders set status='expired', closed_at=now() where order_id=$1", [o2.order_id]);
    await settle(await token(B, o2.order_id, "25000", "TZS", "LATE-2"));
    await root("update public.platform_subscription_invoices set status='void', void_reason='Voided by admin' where id=$1", [inv2]);
    const u = await q1("select id from public.unmatched_payments where order_id=$1", [o2.order_id]);
    await denied(as(U.platform, "select public.apply_unmatched_platform_payment($1,'try to apply to void invoice')", [u.id]), /not open/);
    assert.equal((await as(U.platform, "select public.resolve_unmatched_platform_review($1,'refund_required','Refund via AzamPay portal') r", [u.id])).rows[0].r.status, "refund_required");
  });
});

describe("P1-6 renewal keeps the school's billing cycle", () => {
  const cases = [["monthly", "25000.00", "1 month"], ["quarterly", "71250.00", "3 months"], ["annual", "270000.00", "1 year"]];
  for (const [cycle, price, interval] of cases) {
    test(`${cycle}: renewal invoice uses the ${cycle} price and period`, async () => {
      const owner = await newUser(`own-${cycle}`);
      const sch = await school(owner, `Ren${cycle}`);
      await root("update public.school_subscriptions set plan_key='standard', status='active', billing_cycle=$2, renews_on=current_date+3 where school_id=$1", [sch, cycle]);
      const r = (await as(U.platform, "select public.run_subscription_renewals() r")).rows[0].r;
      // A contended sweep returns {skipped:1, renewals_created:0} by design (lock 727002). That is a
      // different outcome from "there was nothing to renew", and treating it as one is what made this
      // assertion fail on a hosted run while passing every time it ran alone. Fail loudly and say which.
      assert.notEqual(r.skipped, 1, `the sweep was skipped, not run: ${r.reason ?? "no reason given"}`);
      assert.ok(r.renewals_created >= 1, `expected a renewal, got ${JSON.stringify(r)}`);
      const inv = await q1("select billing_cycle, total_amount::text t, period_start::text s, period_end::text e, is_renewal from public.platform_subscription_invoices where school_id=$1 and is_renewal", [sch]);
      assert.equal(inv.billing_cycle, cycle);
      assert.equal(inv.t, price);
      assert.equal(inv.is_renewal, true);
      const exp = await q1("select ($1::date + $2::interval)::date - 1 e, (current_date + 3)::text s", [inv.s, interval]);
      assert.equal(inv.e, exp.e.toISOString ? exp.e.toISOString().slice(0, 10) : String(exp.e));
      assert.equal(inv.s, exp.s);
    });
  }
  test("the renewal job is idempotent", async () => {
    const before = (await q1("select count(*)::int n from public.platform_subscription_invoices where is_renewal")).n;
    await as(U.platform, "select public.run_subscription_renewals()");
    assert.equal((await q1("select count(*)::int n from public.platform_subscription_invoices where is_renewal")).n, before);
  });
  test("an invalid cycle is rejected by the database (no silent monthly fallback)", async () => {
    await denied(root("update public.school_subscriptions set billing_cycle='weekly' where school_id=$1", [A]), /violates check/);
    await denied(as(U.platform, "select public.platform_change_plan($1,'standard','weekly','Bad cycle test')", [A]), /Invalid billing cycle/);
  });
});

describe("P1-7 invoice numbers come from a sequence", () => {
  test("generated numbers are unique and strictly increasing", async () => {
    const nums = [];
    for (let i = 0; i < 6; i++) {
      const inv = await mkInvoice(B, 100 + i * 31);
      nums.push((await q1("select invoice_number from public.platform_subscription_invoices where id=$1", [inv])).invoice_number);
    }
    assert.equal(new Set(nums).size, nums.length);
    const ints = nums.map((x) => Number(x.slice(4)));
    ints.slice(1).forEach((v, i) => assert.ok(v > ints[i]));
  });
  test("no read-then-increment pattern remains in the function", async () => {
    const src = (await q1("select pg_get_functiondef('public.create_platform_invoice(uuid,text,text,date,date,boolean,boolean,uuid)'::regprocedure) d")).d;
    assert.match(src, /nextval\('public\.platform_invoice_seq'/);
    assert.doesNotMatch(src, /max\s*\(/i);
  });
  test("two concurrent sessions each get a distinct number without blocking", async () => {
    const c2 = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c2.connect();
    try {
      await c2.query("begin");
      const a = (await root("select nextval('public.platform_invoice_seq') v")).rows[0].v;   // uncommitted
      const b = (await c2.query("select nextval('public.platform_invoice_seq') v")).rows[0].v; // other session
      assert.notEqual(a, b);
    } finally {
      await c2.query("rollback");
      await c2.end();
    }
  });
});

describe("P1-5 reconciliation queue: bounded, retried, fair, visible", () => {
  const claim = (limit, per) => asSettlement("select * from public.claim_platform_orders_for_reconciliation($1,$2)", [limit, per]);
  let orders = {};
  before(async () => {
    await root("update public.platform_checkout_orders set next_check_at = null, status = case when status in ('pending','processing') then 'cancelled' else status end, closed_at = coalesce(closed_at, now()) where status in ('pending','processing')");
    orders.A = []; orders.B = [];
    for (let i = 0; i < 4; i++) orders.A.push((await checkout(U.ownerA, A, await mkInvoice(A, 200 + i * 40))).order_id);
    orders.B.push((await checkout(U.ownerB, B, await mkInvoice(B, 500))).order_id);
    await root("update public.platform_checkout_orders set next_check_at = now() - interval '1 minute' where order_id = any($1)", [[...orders.A, ...orders.B]]);
  });
  test("claiming is FAIR across schools and bounded per school", async () => {
    const r = (await claim(4, 2)).rows;
    assert.equal(r.filter((x) => x.school_id === A).length, 2);
    assert.equal(r.filter((x) => x.school_id === B).length, 1, "the small school is not starved by the large backlog");
    assert.ok(r.every((x) => x.check_attempts === 1));
  });
  test("claimed orders are leased: an immediate second worker gets the remainder, a third gets nothing", async () => {
    const second = (await claim(10, 10)).rows;
    assert.equal(second.length, 2);
    assert.equal((await claim(10, 10)).rows.length, 0);
  });
  test("backoff schedule is stored, matches TypeScript, and is monotonic", async () => {
    for (const [attempts, status] of [[0, "pending"], [2, "pending"], [3, "pending"], [7, "processing"], [12, "pending"], [30, "pending"], [5, "expired"]]) {
      const s = (await q1("select extract(epoch from public.platform_next_check_delay($1,$2))::int s", [attempts, status])).s;
      assert.equal(s, nextCheckDelaySeconds(attempts, status), `${status}/${attempts}`);
    }
    const o = orders.A[0];
    await root("update public.platform_checkout_orders set check_attempts=7 where order_id=$1", [o]);
    await asSettlement("select public.record_platform_reconcile_result($1,'pending','PENDING')", [o]);
    const row = await q1("select extract(epoch from (next_check_at - now()))::int d, last_provider_status s from public.platform_checkout_orders where order_id=$1", [o]);
    assert.ok(row.d > 100 && row.d <= 120, `next check in ${row.d}s`);
    assert.equal(row.s, "PENDING");
  });
  test("an unpaid order is closed ONLY after the window elapsed AND the provider answered 'not paid'", async () => {
    const o = orders.A[1];
    await asSettlement("select public.record_platform_reconcile_result($1,'pending','PENDING')", [o]);
    assert.equal((await q1("select status from public.platform_checkout_orders where order_id=$1", [o])).status, "pending", "window still open");
    await root("update public.platform_checkout_orders set window_ends_at = now() - interval '1 minute' where order_id=$1", [o]);
    await asSettlement("select public.record_platform_reconcile_result($1,'error',null,'provider-unreachable')", [o]);
    assert.equal((await q1("select status from public.platform_checkout_orders where order_id=$1", [o])).status, "pending", "provider error alone must not expire a payer's order");
    await asSettlement("select public.record_platform_reconcile_result($1,'pending','PENDING')", [o]);
    const row = await q1("select status, close_reason, next_check_at is not null tail from public.platform_checkout_orders where order_id=$1", [o]);
    assert.deepEqual([row.status, row.close_reason, row.tail], ["expired", "window-elapsed-unpaid-at-provider", true]);
  });
  test("a provider outage never strands an order forever: expired after window + 2h, tail checks continue", async () => {
    const o = orders.A[2];
    await root("update public.platform_checkout_orders set window_ends_at = now() - interval '3 hours' where order_id=$1", [o]);
    await asSettlement("select public.record_platform_reconcile_result($1,'error',null,'timeout')", [o]);
    assert.equal((await q1("select close_reason from public.platform_checkout_orders where order_id=$1", [o])).close_reason, "provider-unreachable-after-window");
  });
  test("expired orders keep being checked for 24h (late success is caught), then stop", async () => {
    const o = orders.A[1];
    await root("update public.platform_checkout_orders set next_check_at = now() - interval '1 second' where order_id=$1", [o]);
    assert.ok((await claim(10, 10)).rows.some((x) => x.order_id === o && x.status === "expired"));
    await root("update public.platform_checkout_orders set next_check_at = now() - interval '1 second', closed_at = now() - interval '25 hours' where order_id=$1", [o]);
    assert.ok(!(await claim(10, 10)).rows.some((x) => x.order_id === o));
    await asSettlement("select public.record_platform_reconcile_result($1,'pending','PENDING')", [o]);
    assert.equal((await q1("select next_check_at from public.platform_checkout_orders where order_id=$1", [o])).next_check_at, null);
  });
  test("'done' closes an order whose money went to the review queue so it cannot be paid twice", async () => {
    const o = orders.B[0];
    await asSettlement("select public.record_platform_reconcile_result($1,'done','paid','payment-needs-review:amount-mismatch')", [o]);
    const row = await q1("select status, close_reason, next_check_at from public.platform_checkout_orders where order_id=$1", [o]);
    assert.deepEqual([row.status, row.close_reason, row.next_check_at], ["failed", "payment-needs-review:amount-mismatch", null]);
  });
  test("browser polling cooldown: one provider check per order per 8 seconds", async () => {
    const o = orders.A[3];
    await root("update public.platform_checkout_orders set last_checked_at = null where order_id=$1", [o]);
    const gate = async () => (await asSettlement("select public.platform_poll_allowed($1, interval '8 seconds') a", [o])).rows[0].a;
    assert.equal(await gate(), true);
    assert.equal(await gate(), false);
    await root("update public.platform_checkout_orders set last_checked_at = now() - interval '10 seconds' where order_id=$1", [o]);
    assert.equal(await gate(), true);
  });
  test("worker functions are not callable by application users", async () => {
    await denied(as(U.platform, "select * from public.claim_platform_orders_for_reconciliation(5,2)"), /permission denied/i);
    await denied(as(U.platform, "select public.record_platform_reconcile_result('sub260101-abcd1234','done','x')"), /permission denied/i);
  });
  test("pending payments are visible to the school (and only to it)", async () => {
    const mine = (await as(U.ownerA, "select count(*)::int n from public.platform_pending_payments")).rows[0].n;
    const other = (await as(U.ownerA, "select count(*)::int n from public.platform_pending_payments where school_id=$1", [B])).rows[0].n;
    assert.ok(mine >= 1);
    assert.equal(other, 0);
  });
  test("checkout validates the provider and respects the kill switch", async () => {
    await denied(checkout(U.ownerB, B, await mkInvoice(B, 900), "Bogus"), /Invalid MNO provider/);
    await root("update public.system_settings set value='off' where key='platform_payments_enabled'");
    await denied(checkout(U.ownerB, B, await mkInvoice(B, 940)), /disabled/);
    await root("update public.system_settings set value='on' where key='platform_payments_enabled'");
  });
});
