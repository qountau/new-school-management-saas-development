// Cycle 20: the review queue state machine (S2-062), and refunds of parked money (S2-063).
// Run: tsx --test tests/db/section2-parked-money-state.test.mjs
//
// Measured before the fixes:
//   * replaying a parked order answered {status:'paid', payment_id:null} and webhook.ts said
//     "Settled" -- the invoice was never credited;
//   * resolve_unmatched_payment(..., 'refund_required', ...) closed the queue row and recorded
//     nothing about money leaving: no reversal, no provider reference, no amount.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, cls, student, accountant;

async function as(user, text, params = [], reason = null) {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    // S2-055: money dated before today must be explained; the fixture pays in January
    if (reason) await c.query("select set_config('app.money_backdate_reason', $1, true)", [reason]);
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
    await c.query("select set_config('app.money_backdate_reason', '', true)");
  }
}
let spn = 0;
const root = async (t, p = []) => {
  const sp = `r${++spn}`;
  await c.query(`savepoint ${sp}`);
  try { const r = await c.query(t, p); await c.query(`release savepoint ${sp}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${sp}`); throw e; }
};
const q1 = async (t, p) => (await root(t, p)).rows[0];
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

let invSeq = 0;
const invoiceByParked = new Map();
const invoiceOf = (unmatchedId) => invoiceByParked.get(unmatchedId);
/** A charge parked exactly the way S2-060 parks one: month closed, order paid, no payment. */
async function parkedCharge() {
  const inv = (await root(`insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,currency,total_amount,issued_on,due_on,status)
    values ($1,$2,$3,$4,'TZS',100000,'2026-01-10','2026-02-10','issued') returning id`,
    [S, student, year, `P-${tag}-${++invSeq}`])).rows[0].id;
  const order = (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255700000000','b@t.local') r",
    [S, student, inv, 100000])).rows[0].r;
  const token = (await root("select public.issue_settlement_token($1,$2,$3,'TZS',$4,'REF','school_fee') t",
    [S, order.order_id, 100000, `AZ${tag}${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`])).rows[0].t;
  const settled = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [token])).rows[0].r;
  assert.equal(settled.status, "unmatched", "the fixture must actually park the charge");
  const parked = await q1("select id, status, reason from public.unmatched_payments where school_id=$1 and order_id=$2", [S, order.order_id]);
  invoiceByParked.set(parked.id, inv);
  return { inv, order, parked, settled };
}
const replay = async (orderId) => {
  const t = (await root("select public.issue_settlement_token($1,$2,$3,'TZS',$4,'REF','school_fee') t",
    [S, orderId, 100000, `AZ${tag}${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`])).rows[0].t;
  return (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [t])).rows[0].r;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "acct", "head", "teacher"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Parked ${tag}`, `park-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);
  await root("update public.system_settings set value='on' where key='online_payments_enabled'");

  accountant = (await root("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, U.acct])).rows[0].id;
  const rid = (await q1("select id from public.roles where school_id=$1 and key='accountant'", [S])).id;
  await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, accountant, rid]);

  // S2-065: the headmaster must be able to SEE the queue (they alone can complete a refund)
  const give = async (user, key) => {
    const mid = (await root("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, user])).rows[0].id;
    const rid = (await q1("select id from public.roles where school_id=$1 and key=$2", [S, key])).id;
    await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mid, rid]);
  };
  await give(U.head, "headmaster");
  await give(U.teacher, "teacher");

  year = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).id;
  cls = (await q1("insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).id;
  student = (await q1("insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Zawadi','Mushi','female','2018-05-05') returning id", [S])).id;
  await root("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, student, year, cls]);
  // the month containing the settlement date, closed -- the state S2-060 parks into
  await root(`insert into public.financial_periods (school_id,period_year,period_month,status,closed_by,closed_at,closed_reason)
    values ($1, extract(year from current_date)::int, extract(month from current_date)::int, 'closed', $2, now(), 'monthly close')`, [S, U.owner]);
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-062 parked money is never reported as paid", () => {
  test("the park itself is visible in the queue the UI reads", async () => {
    const { parked } = await parkedCharge();
    assert.equal(parked.status, "pending_review");
    assert.equal(parked.reason, "late_after_closure");
  });

  test("replaying a parked order answers awaiting_review, not paid", async () => {
    const { order } = await parkedCharge();
    const r = await replay(order.order_id);
    assert.equal(r.status, "unmatched");
    assert.equal(r.reason, "awaiting_review");
    assert.notEqual(r.status, "paid");
  });

  test("sync_gateway_order refuses the same replay (as the owner: S2-050 keeps it unreachable)", async () => {
    const { order } = await parkedCharge();
    // S2-050: the allocation core is owner-only, reached through the definer settle path. An
    // application role must be refused before it can even ask the question.
    await assert.rejects(as(U.owner, "select public.sync_gateway_order($1,$2,'paid',$3,$4,$5,null)",
      [S, order.order_id, "REF", `AZ${randomUUID().replace(/-/g, "").slice(0, 10)}`, 100000]),
      (e) => e.code === "42501");
    // owner privileges (not an application role), with an identity so the core's own auth check
    // passes -- that combination is the only caller that can reach this function at all
    await root("select set_config('request.jwt.claim.sub', $1, false)", [U.owner]);
    const r = (await root("select public.sync_gateway_order($1,$2,'paid',$3,$4,$5,null) r",
      [S, order.order_id, "REF", `AZ${randomUUID().replace(/-/g, "").slice(0, 10)}`, 100000])).rows[0].r;
    await root("select set_config('request.jwt.claim.sub', '', false)");
    assert.equal(r.status, "unmatched");
    assert.equal(r.reason, "awaiting_review");
  });

  test("a parked order still reports paid once the queue says applied", async () => {
    const { order, parked } = await parkedCharge();
    // the money has to be recorded somewhere first: an admin-recorded payment that matches
    const pay = (await as(U.owner, "select public.record_payment($1,$2,100000,'cash',null,'2026-01-15'::date,'P',$3,$4) r",
      [S, student, `park-${tag}-${parked.id.slice(0, 6)}`, invoiceOf(parked.id)], "January payment entered from the bank statement")).rows[0].r;
    assert.ok(pay, "a payment was recorded for the applied case");
    const payId = (await q1("select id from public.payments where school_id=$1 order by created_at desc limit 1", [S])).id;
    await as(U.acct, "select public.resolve_unmatched_payment($1,'applied','matched the bank statement', $2)", [parked.id, payId]);
    const r = await replay(order.order_id);
    assert.equal(r.status, "paid");
    assert.ok(r.payment_id, "an applied charge answers with the payment that settled it");
  });

  test("the order table still records one charge per order", async () => {
    const n = (await q1("select count(*)::int n from public.gateway_orders where school_id=$1", [S])).n;
    assert.ok(n >= 3, "each fixture created its own order");
  });
});

describe("S2-063 a refund of parked money must record the money leaving", () => {
  test("marking refund required records a request, and no refund yet", async () => {
    const { parked } = await parkedCharge();
    await as(U.acct, "select public.resolve_unmatched_payment($1,'refund_required','parent asked for the money back',null)", [parked.id]);
    const row = await q1("select status, refund_reference, refunded_at, refunded_amount from public.unmatched_payments where id=$1", [parked.id]);
    assert.equal(row.status, "refund_required");
    assert.equal(row.refund_reference, null, "a request is not a completed refund");
    assert.equal(row.refunded_at, null);

    const actions = (await root("select action from public.audit_logs where school_id=$1 and action like 'payments.unmatched%' order by created_at", [S])).rows.map((r) => r.action);
    assert.ok(actions.includes("payments.unmatched_refund_requested"), "the request is on the trail");
    assert.ok(!actions.includes("payments.unmatched_refunded"), "nothing claims the money moved");
  });

  test("completing it needs the reference and the refund permission", async () => {
    const { parked } = await parkedCharge();
    await as(U.acct, "select public.resolve_unmatched_payment($1,'refund_required','parent asked for the money back',null)", [parked.id]);

    // the accountant may request but not complete: returning money is the headmaster's call
    await assert.rejects(as(U.acct, "select public.complete_unmatched_refund($1,'MPESA-REF-1','collected')", [parked.id]),
      (e) => e.code === "42501");
    // and a completion with no reference proves nothing
    await assert.rejects(as(U.owner, "select public.complete_unmatched_refund($1,'','collected')", [parked.id]),
      (e) => e.code === "22023");

    const done = (await as(U.owner, "select public.complete_unmatched_refund($1,'MPESA-REF-1','parent collected cash') r", [parked.id])).rows[0].r;
    assert.equal(done.refunded, true);
    const row = await q1("select refund_reference, refunded_amount::text, refunded_at is not null done from public.unmatched_payments where id=$1", [parked.id]);
    assert.deepEqual(row, { refund_reference: "MPESA-REF-1", refunded_amount: "100000.00", done: true });

    const audit = await q1("select metadata from public.audit_logs where school_id=$1 and action='payments.unmatched_refunded' order by created_at desc limit 1", [S]);
    assert.equal(audit.metadata.provider_refund_reference, "MPESA-REF-1");
    assert.equal(audit.metadata.amount, "100000.00");
  });

  test("the same refund cannot be completed twice", async () => {
    const { parked } = await parkedCharge();
    await as(U.acct, "select public.resolve_unmatched_payment($1,'refund_required','parent asked for the money back',null)", [parked.id]);
    await as(U.owner, "select public.complete_unmatched_refund($1,'MPESA-REF-A','collected')", [parked.id]);
    await assert.rejects(as(U.owner, "select public.complete_unmatched_refund($1,'MPESA-REF-B','collected again')", [parked.id]),
      (e) => e.code === "55000" && /already completed/.test(e.message));
    const resolutions = (await root("select resolution from public.unmatched_payment_resolutions where unmatched_id=$1 and resolution='refund_completed'", [parked.id])).rows;
    assert.equal(resolutions.length, 1);
  });

  test("a refunded parked charge can never be settled afterwards", async () => {
    const { order, parked } = await parkedCharge();
    await as(U.acct, "select public.resolve_unmatched_payment($1,'refund_required','parent asked for the money back',null)", [parked.id]);
    await as(U.owner, "select public.complete_unmatched_refund($1,'MPESA-REF-C','collected')", [parked.id]);
    const r = await replay(order.order_id);
    assert.equal(r.status, "rejected");
    assert.equal(r.reason, "payment_refunded");
    assert.equal(r.terminal, true);
  });

  test("a charge that is only queued cannot be refunded through the payment path", async () => {
    const { parked } = await parkedCharge();
    // there is no payment row for a parked charge, so refund_payment has nothing to reverse --
    // the queue is the only way, which is exactly why it needed a completion path
    await assert.rejects(as(U.owner, "select public.refund_payment($1,$2,'MPESA-REF-Z','refund the parent')", [S, parked.id]),
      (e) => e.code === "P0002");
    const payments = await q1(`select count(*)::int n from public.payments p join public.gateway_orders g
      on g.school_id=p.school_id and g.payment_id=p.id where g.school_id=$1 and g.order_id=(select order_id from public.unmatched_payments where id=$2)`, [S, parked.id]);
    assert.equal(payments.n, 0);
  });
});

describe("S2-065 the queue is readable by the desk that must release the money", () => {
  test("the headmaster can read a parked charge but cannot decide it", async () => {
    const { parked } = await parkedCharge();
    // before this policy the headmaster's SELECT silently matched 0 rows, so the completion
    // control never rendered and only the owner could finish a refund
    assert.equal((await as(U.head, "select public.has_permission($1,'finance.record_payment') p", [S])).rows[0].p, false);
    assert.equal((await as(U.head, "select public.has_permission($1,'finance.approve_refund') p", [S])).rows[0].p, true);
    const seen = (await as(U.head, "select count(*)::int n from public.unmatched_payments where id=$1", [parked.id])).rows[0].n;
    assert.equal(seen, 1, "the headmaster can see the charge awaiting a refund decision");
    await assert.rejects(as(U.head, "select public.resolve_unmatched_payment($1,'dismissed','not our charge',null)", [parked.id]),
      (e) => e.code === "42501");
  });

  test("a teacher still sees nothing in the queue", async () => {
    assert.equal((await as(U.teacher, "select count(*)::int n from public.unmatched_payments")).rows[0].n, 0);
  });

  test("reading the queue stays inside one school", async () => {
    const other = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
      [await newUser("other"), `Other ${tag}`, `other-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
    const foreign = (await root(`insert into public.unmatched_payments
      (domain,school_id,order_id,amount,currency,reason,status,seen_count,first_seen_at,last_seen_at,provider_amount,provider_currency,evidence_status,evidence_confirmed_at)
      values ('school_fee',$1,$2,10000,'TZS','late_after_closure','pending_review',1,now(),now(),10000,'TZS','provider_confirmed',now()) returning id`,
      [other, `pay999999-x${tag}`])).rows[0].id;
    assert.equal((await as(U.head, "select count(*)::int n from public.unmatched_payments where id=$1", [foreign])).rows[0].n, 0,
      "another school's parked charge is invisible");
  });
});
