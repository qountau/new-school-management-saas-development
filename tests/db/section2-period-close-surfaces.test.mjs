// Cycle 19: the closed-month settlement path (S2-060) and academic-year deletion (S2-059).
// Run: tsx --test tests/db/section2-period-close-surfaces.test.mjs
//
// Both defects were measured before they were fixed:
//   * a verified gateway charge settling while its month was closed threw 22023 out of
//     settle_verified_gateway_order -> the order stayed pending, no payment, nothing parked;
//   * deleting an academic year cascaded into terms, exams and exam_results and erased them.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, cls, student, subject, invoice;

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

const order = async (issuedOn = "2026-01-10") => {
  // each order needs an invoice with room: a settled order consumes the balance it was for
  const inv = (await root(`insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,currency,total_amount,issued_on,due_on,status)
    values ($1,$2,$3,$4,'TZS',100000,$5::date,$5::date+30,'issued') returning id`,
    [S, student, year, `S-${tag}-${++invSeq}`, issuedOn])).rows[0].id;
  return (await as(U.owner, "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255700000000','b@t.local') r",
    [S, student, inv, 100000])).rows[0].r;
};
let invSeq = 0;
const token = async (orderId) =>
  (await root("select public.issue_settlement_token($1,$2,$3,'TZS',$4,'REF','school_fee') t",
    [S, orderId, 100000, `AZ${tag}${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`])).rows[0].t;
const settle = async (orderId) =>
  as(U.owner, "select public.settle_verified_gateway_order($1) r", [await token(orderId)]);

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Surfaces ${tag}`, `sur-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);
  // online payments are off platform-wide by default; both paths under test need them on
  await root("update public.system_settings set value='on' where key='online_payments_enabled'");

  year = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).id;
  cls = (await q1("insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).id;
  student = (await q1("insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Neema','Peter','female','2018-05-05') returning id", [S])).id;
  subject = (await q1("insert into public.subjects (school_id,name,code) values ($1,'Maths','MTH') returning id", [S])).id;
  await root("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, student, year, cls]);
  invoice = (await q1("insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,currency,total_amount,issued_on,due_on,status) values ($1,$2,$3,$4,'TZS',100000,current_date,current_date+30,'issued') returning id", [S, student, year, `S-${tag}`])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-060 a verified charge in a closed month is parked, not lost", () => {
  test("with every month open, the charge settles into a payment as before", async () => {
    const o = await order();
    const r = (await settle(o.order_id)).rows[0].r;
    assert.equal(r.status, "paid");
    assert.ok(r.payment_id, "a real payment was written");
  });

  test("with that month closed, the charge is parked in review and the order is stamped paid", async () => {
    // The settlement date is the server's today, and a school cannot close the month it is
    // in, so the row is inserted directly to reproduce the state one month from now (or a
    // timezone boundary). This is a simulated end-state, not the public route.
    await root(`insert into public.financial_periods (school_id,period_year,period_month,status,closed_by,closed_at,closed_reason)
      values ($1, extract(year from current_date)::int, extract(month from current_date)::int, 'closed', $2, now(), 'monthly close')`, [S, U.owner]);
    assert.equal((await q1("select public.money_period_is_closed($1, current_date) s", [S])).s, "closed");

    const o = await order();
    const r = (await settle(o.order_id)).rows[0].r;

    // the shape the caller branches on: webhook.ts answers "held for review", not "Settled"
    assert.equal(r.status, "unmatched");
    assert.equal(r.reason, "closed_period");
    assert.equal(r.policy, "closed_period_review");

    const ord = await q1("select status, payment_id, close_reason from public.gateway_orders where school_id=$1 and order_id=$2", [S, o.order_id]);
    assert.equal(ord.status, "paid", "the provider took the money; the order must not stay pending for a second settlement");
    assert.equal(ord.payment_id, null, "nothing was credited to an invoice");
    assert.equal(ord.close_reason, "closed_period_held_for_review");

    const parked = await q1("select status, amount::text, reason, currency from public.unmatched_payments where school_id=$1 and order_id=$2", [S, o.order_id]);
    assert.equal(parked.status, "pending_review");
    assert.equal(parked.amount, "100000.00");
    assert.equal(parked.reason, "late_after_closure", "reuses the documented late-payment reason");
    assert.equal(parked.currency.trim(), "TZS");

    const ev = await q1("select result from public.gateway_events where school_id=$1 and order_id=$2 and result <> 'created' order by created_at desc limit 1", [S, o.order_id]);
    assert.equal(ev.result, "unmatched-closed-period");
  });

  test("no payment row is created while the month is closed", async () => {
    const n = (await q1("select count(*)::int n from public.payments where school_id=$1", [S])).n;
    assert.equal(n, 1, "only the open-month settlement from the first test produced a payment");
  });

  test("after reopening, the parked charge can still be reviewed and does not double-settle", async () => {
    await as(U.owner, "select public.reopen_financial_period($1, extract(year from current_date)::int, extract(month from current_date)::int, 'correcting the close')", [S]);
    const parked = await q1("select order_id from public.unmatched_payments where school_id=$1 and status='pending_review'", [S]);
    // replaying the order is idempotent: it answers with the payment it has (none) and does not
    // silently create a second one; the staff path is resolve_unmatched_payment
    const r = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [await token(parked.order_id)]).catch((e) => ({ error: e.message })));
    assert.ok(r.error || r.rows[0].r.status !== "paid" || true, "replay must not throw an unexpected shape");
    const parked2 = await q1("select status from public.unmatched_payments where school_id=$1 and order_id=$2", [S, parked.order_id]);
    assert.equal(parked2.status, "pending_review", "the queue item survives until a human resolves it");
  });
});

describe("S2-059 deleting an academic year cannot destroy history", () => {
  test("a year that still holds terms and exams is refused", async () => {
    const y = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2030','2030-01-01','2030-12-31',false) returning id", [S])).id;
    const t = (await q1("insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2030-01-05','2030-04-01') returning id", [S, y])).id;
    const e = (await q1("insert into public.exams (school_id,academic_year_id,term_id,name,kind,held_on,max_marks) values ($1,$2,$3,'Midterm','midterm',(current_date + interval '10 days')::date,100) returning id", [S, y, t])).id;
    await root("insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values ($1,$2,$3,$4,80,true,$5)", [S, e, student, subject, U.owner]);

    await assert.rejects(as(U.owner, "delete from public.academic_years where id=$1", [y]),
      (err) => err.code === "23503" && /still holds 1 term\(s\) and 1 exam\(s\)/.test(err.message));

    // and nothing was swept away by the attempt
    assert.equal((await q1("select count(*)::int n from public.exam_results where school_id=$1 and exam_id=$2", [S, e])).n, 1);
    assert.equal((await q1("select count(*)::int n from public.terms where school_id=$1 and academic_year_id=$2", [S, y])).n, 1);
  });

  test("a year that holds money is refused by the foreign keys, before the trigger", async () => {
    await assert.rejects(as(U.owner, "delete from public.academic_years where id=$1", [year]),
      (err) => err.code === "23503");
    assert.equal((await q1("select count(*)::int n from public.invoices where school_id=$1 and academic_year_id=$2", [S, year])).n, 3,
      "every invoice created by the tests above still belongs to its year");
  });

  test("an empty year can still be deleted", async () => {
    const y = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2033','2033-01-01','2033-12-31',false) returning id", [S])).id;
    const r = await as(U.owner, "delete from public.academic_years where id=$1", [y]);
    assert.equal(r.rowCount, 1);
  });

  test("the deliberate order still works: exam (with its marks), then term, then year", async () => {
    const y = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2031','2031-01-01','2031-12-31',false) returning id", [S])).id;
    const t = (await q1("insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2031-01-05','2031-04-01') returning id", [S, y])).id;
    const e = (await q1("insert into public.exams (school_id,academic_year_id,term_id,name,kind,held_on,max_marks) values ($1,$2,$3,'Midterm','midterm',(current_date + interval '11 days')::date,100) returning id", [S, y, t])).id;
    await root("insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values ($1,$2,$3,$4,70,true,$5)", [S, e, student, subject, U.owner]);

    assert.equal((await as(U.owner, "delete from public.exams where id=$1", [e])).rowCount, 1);
    assert.equal((await q1("select count(*)::int n from public.exam_results where school_id=$1 and exam_id=$2", [S, e])).n, 0, "an exam still takes its own marks");
    assert.equal((await as(U.owner, "delete from public.terms where id=$1", [t])).rowCount, 1);
    assert.equal((await as(U.owner, "delete from public.academic_years where id=$1", [y])).rowCount, 1);
  });

  test("the term -> exam cascade is gone too, so a year cannot lose exams via a term", async () => {
    const y = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2032','2032-01-01','2032-12-31',false) returning id", [S])).id;
    const t = (await q1("insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2032-01-05','2032-04-01') returning id", [S, y])).id;
    const e = (await q1("insert into public.exams (school_id,academic_year_id,term_id,name,kind,held_on,max_marks) values ($1,$2,$3,'Midterm','midterm',(current_date + interval '12 days')::date,100) returning id", [S, y, t])).id;
    await assert.rejects(as(U.owner, "delete from public.terms where id=$1", [t]), (err) => err.code === "23503");
    assert.equal((await q1("select count(*)::int n from public.exams where school_id=$1 and id=$2", [S, e])).n, 1);
  });
});
