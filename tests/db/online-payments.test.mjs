// AzamPay online orders: the DB-side contract (gate, balance check, idempotency,
// secret-column constraints, settlement fallback). Gateway HTTP is NOT exercised here.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, term, cls, st, invoiceId;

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
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));

// Direct sync_gateway_order calls are revoked from application roles.  The ONLY settlement path is:
//   settlement_service issues a single-use token (verified amount + currency + order),
//   then the application role consumes it in settle_verified_gateway_order().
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
async function verifiedSettle(user, orderId, amount, transid, currency) {
  const cur = currency ?? (await root("select currency from public.gateway_orders where school_id=$1 and order_id=$2", [S, orderId])).rows[0].currency;
  const tok = (await asSettlement("select public.issue_settlement_token($1,$2,$3,$4,$5,$6,'school_fee') t", [S, orderId, amount, cur, transid, transid])).rows[0].t;
  return (await as(user, "select public.settle_verified_gateway_order($1) r", [tok])).rows[0].r;
}
// A pupil with a billed balance and NO live checkout, so the cap can be exercised.
const noCheckoutPupil = async (amount) => {
  const p = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,$2,'Cap','male','2018-05-05') returning id",
    [S, `Cap${id().slice(0, 6)}`])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, p, year, cls]);
  const fs = (await as(U.bursar, "insert into public.fee_structures (school_id,academic_year_id,class_id,name) values ($1,$2,$3,$4) returning id",
    [S, year, cls, `cap-${id().slice(0, 6)}`])).rows[0].id;
  const cat = (await root("select id from public.fee_categories where school_id=$1 limit 1", [S])).rows[0].id;
  await as(U.bursar, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,billing_cycle,effective_from) values ($1,$2,$3,$4,'one_time','2026-01-01')",
    [S, fs, cat, String(amount)]);
  // The engine only bills students ENROLLED in the fee structure's year.
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4) on conflict do nothing", [S, p, year, cls]);
  const n = (await as(U.owner, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date) n", [S, fs, term, p, "2026-10-01", 1, 30, "2026-10-01"])).rows[0].n;
  if (!n) throw new Error("fixture: no invoice generated for the cap pupil (fee structure not matched?)");
  return p;
};
// A real invoice for the fixture pupil, so one case cannot be handed another's order.
const freshInvoice = async (amount) => {
  const fs = (await as(U.bursar, "insert into public.fee_structures (school_id,academic_year_id,class_id,name) values ($1,$2,$3,$4) returning id",
    [S, year, cls, `case-${id().slice(0, 6)}`])).rows[0].id;
  const cat = (await root("select id from public.fee_categories where school_id=$1 limit 1", [S])).rows[0].id;
  await as(U.bursar, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,billing_cycle,effective_from) values ($1,$2,$3,$4,'one_time','2026-01-01')",
    [S, fs, cat, String(amount)]);
  const n = (await as(U.owner, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date) n", [S, fs, term, st, "2026-10-01", 1, 30, "2026-10-01"])).rows[0].n;
  if (!n) throw new Error("fixture: no invoice generated for the fixture pupil");
  return (await root("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, st, fs])).rows[0].id;
};
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "bursar"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Mlimani ${tag}`, `mlimani-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  const bemail = (await root("select email from auth.users where id=$1", [U.bursar])).rows[0].email;
  const acc = (await root("select id from public.roles where school_id=$1 and key='accountant'", [S])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, bemail, acc]);

  year = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  term = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'Term',1,'2026-10-01','2026-12-20') returning id", [S, year])).rows[0].id;
  cls = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Standard 1','primary',1) returning id", [S])).rows[0].id;
  const cat = (await as(U.bursar, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).rows[0].id;
  const fs = (await as(U.bursar, "insert into public.fee_structures (school_id,academic_year_id,class_id,name) values ($1,$2,$3,'Std 1') returning id", [S, year, cls])).rows[0].id;
  await as(U.bursar, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount) values ($1,$2,$3,'100000')", [S, fs, cat]);
  st = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Amina','Order','female','2018-05-05') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, st, year, cls]);
  invoiceId = (await root("select id from public.invoices where school_id=$1 and student_id=$2 limit 1", [S, st])).rows[0].id;
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("online payments stay OFF until explicitly enabled", () => {
  test("create_gateway_order refuses while the platform flag is off", async () => {
    await root("update public.system_settings set value='off' where key='online_payments_enabled'");
    await denied(as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255712345678',null)", [S, st, invoiceId, 10000]), /switched off/);
  });

  test("with the flag on, an order is created through the balance check", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    // The cap is checked against a pupil with no live checkout: S2-C2-01 hands back an
    // existing open order before the cap is ever consulted.
    const capPupil = await noCheckoutPupil(100000);
    // The invoice engine bills EVERY fee structure that matches, so ask the database
    // what is actually owed instead of assuming the structure just created is the
    // only one (measured: 200,000 owed, so 100,001 legitimately passed the cap).
    const owed = Number((await root("select coalesce(sum(balance),0)::text b from public.invoice_balances where school_id=$1 and student_id=$2 and status='issued'", [S, capPupil])).rows[0].b);
    assert.ok(owed > 0, "the cap pupil owes something");
    await denied(as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255712345678',null)", [S, capPupil, null, owed + 1]), /exceeds the outstanding balance/);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer Name','+255712345678',null) r", [S, st, invoiceId, 100000])).rows[0].r;
    assert.match(r.order_id, /^pay\d{6}-[0-9a-f]{8}$/);
    assert.ok(r.public_token.length >= 16);
    const ev = (await root("select count(*)::int n from public.gateway_events where school_id=$1 and order_id=$2 and kind='create'", [S, r.order_id])).rows[0].n;
    assert.equal(ev, 1);
  });

  test("amount mismatch on settle is rejected; no payment is created", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    // One live checkout per debt (S2-C2-01): this case needs a fresh invoice of its own,
    // otherwise it is handed the 100,000 order created just above.
    const inv = await freshInvoice(50000);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, inv, 50000])).rows[0].r;
    // a token for a different amount cannot even be issued
    await denied(verifiedSettle(U.bursar, r.order_id, 49999, "TXN1"), /amount does not match/);
    // and direct settlement is no longer callable by application users
    await denied(as(U.bursar,
      "select public.sync_gateway_order($1,$2,'paid',null,'TXN1',50000,'Buyer',null,null)", [S, r.order_id]), /permission denied/);
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, 0);
  });

  test("duplicate webhook settlement is idempotent: one payment, same id", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    const inv = await freshInvoice(25000);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, inv, 25000])).rows[0].r;
    const first = await verifiedSettle(U.bursar, r.order_id, 25000, "TXN-DUP-1");
    assert.equal(first.status, "paid");
    const second = await verifiedSettle(U.bursar, r.order_id, 25000, "TXN-DUP-1");
    assert.equal(second.payment_id, first.payment_id);
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, 1);
    const o = (await root("select status, payment_id from public.gateway_orders where school_id=$1 and order_id=$2", [S, r.order_id])).rows[0];
    assert.equal(o.status, "paid");
    assert.equal(o.payment_id, first.payment_id);
  });
});

describe("gateway credentials are not readable by finance.record_payment", () => {
  test("bursar sees zero credential rows; settings.manage sees them", async () => {
    await as(U.owner,
      `insert into public.payment_gateways (school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active, updated_by)
       values ($1, 'azampay', 'https://sandbox.azampay.co.tz', 'V-123', 'enc:v1:x:y:z', 'enc:v1:x:y:z', 'enc:v1:x:y:z', true, auth.uid())`,
      [S]);
    const bursarRows = (await as(U.bursar, "select count(*)::int n from public.payment_gateways where school_id=$1", [S])).rows[0].n;
    assert.equal(bursarRows, 0);
    const ownerRows = (await as(U.owner, "select count(*)::int n from public.payment_gateways where school_id=$1", [S])).rows[0].n;
    assert.equal(ownerRows, 1);
  });
});

describe("settlement falls back to another active member when the initiator is gone", () => {
  test("bursar removed after order creation; webhook settles as owner", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    const inv = await freshInvoice(5000);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, inv, 5000])).rows[0].r;
    const bursarMid = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.bursar])).rows[0].id;
    await as(U.owner, "select public.set_membership_status($1,'removed')", [bursarMid]);
    // platform-admin identity settles after the bursar was removed (verified token still required)
    const settled = await verifiedSettle(U.platform, r.order_id, 5000, "TXN-FALLBACK");
    assert.equal(settled.status, "paid");
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, 2);
    const ev = (await root("select payload from public.gateway_events where school_id=$1 and order_id=$2 and kind='sync' order by id desc limit 1", [S, r.order_id])).rows[0];
    assert.ok(ev.payload.settled_as, "settlement records which member it settled as");
    await as(U.owner, "select public.set_membership_status($1,'active')", [bursarMid]);
  });
});

describe("P1-8 school fees: a late success after local cancellation goes to the review queue", () => {
  test("cancelled order + real charge => unmatched_payments, NO payment/receipt, order stays cancelled", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    const inv = await freshInvoice(7000);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, inv, 7000])).rows[0].r;
    await as(U.bursar, "select public.cancel_gateway_order($1,$2,'staff-cancelled')", [S, r.order_id]);
    await denied(as(U.bursar, "select public.cancel_gateway_order($1,$2,'again')", [S, r.order_id]), /not open/);
    const before = (await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n;
    const out = await verifiedSettle(U.bursar, r.order_id, 7000, "TXN-LATE-1");
    assert.equal(out.status, "unmatched");
    assert.equal(out.policy, "late_payment_review");
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, before);
    assert.equal((await root("select status from public.gateway_orders where order_id=$1", [r.order_id])).rows[0].status, "cancelled");
    const u = (await root("select status, reason, amount::text a from public.unmatched_payments where domain='school_fee' and order_id=$1", [r.order_id])).rows[0];
    assert.deepEqual([u.status, u.reason, u.a], ["pending_review", "late_after_closure", "7000.00"]);
    // bursar (finance.record_payment) can see and resolve it; the order can never be flipped to paid
    assert.equal((await as(U.bursar, "select count(*)::int n from public.unmatched_payments where order_id=$1", [r.order_id])).rows[0].n, 1);
    await c.query("savepoint inv");
    await denied(root("update public.gateway_orders set status='paid' where order_id=$1", [r.order_id]), /cannot become paid/);
    await c.query("rollback to savepoint inv");
    const uid = (await root("select id from public.unmatched_payments where order_id=$1", [r.order_id])).rows[0].id;
    await denied(as(U.bursar, "select public.resolve_unmatched_payment($1,'applied','Recorded manually',null)", [uid]), /confirmed payment/);
    assert.equal((await as(U.bursar, "select public.resolve_unmatched_payment($1,'refund_required','Refund to payer via AzamPay') r", [uid])).rows[0].r.status, "refund_required");
  });
  test("a token with the wrong currency is never issued for a school-fee order", async () => {
    const inv = await freshInvoice(3000);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, inv, 3000])).rows[0].r;
    await denied(verifiedSettle(U.bursar, r.order_id, 3000, "TXN-CUR", "USD"), /currency does not match/);
  });
});
