/**
 * Section 6, cycle 15 — a reversed payment froze the invoice for good (S6-19).
 *
 * MEASURED end to end as real actors on a `standard` school created through
 * platform_create_school — owner, accountant and headmaster with the roles onboarding really
 * grants (the refund path needs `finance.approve_refund`, which the accountant does not hold and
 * the headmaster does; that cost two probe runs to discover, so it is pinned here).
 *
 *   1. invoice generated            100,000.00 unpaid
 *   2. record_payment 40,000 cash   balance 60,000.00
 *   3. reverse_payment (headmaster) balance 100,000.00, paid_amount 0.00
 *
 * The balance and the finance overview's `collected` were CORRECT — the view joins payments with
 * status='confirmed', so the reversal stops counting. The defect was the left-behind allocation
 * row: two guards tested for the existence of an allocation rather than for money that moved.
 *
 *   create_installment_plan  REFUSED 22023 "Payments are already allocated to this invoice"
 *   cancel_installment_plan  REFUSED 22023 "...; its installment plan is frozen"
 *   control, same school, clean invoice: create_installment_plan ACCEPTED
 *
 * A family whose cheque bounced, with a 100% outstanding invoice, could neither plan it nor void
 * it. The guards now ask whether a CONFIRMED payment is allocated, which is what their own
 * comments said they meant.
 *
 * S6C19-6 and S6C19-7 are the other direction: the guard must still hold while the money is really
 * there, before the reversal and after a fresh payment. A fix that removed the guard entirely
 * would pass tests 1-5 and fail those two.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S, sp = 0, YEAR, TERM, CLASS, PUPIL, INVOICE, PAYMENT;

const root = async (t, p = []) => {
  const s = `r${++sp}`;
  await c.query(`savepoint ${s}`);
  try { const r = await c.query(t, p); await c.query(`release savepoint ${s}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${s}`); throw e; }
};
const q1 = async (t, p = []) => (await root(t, p)).rows[0];
const as = async (u, t, p = []) => {
  const s = `a${++sp}`;
  await c.query(`savepoint ${s}`);
  let failed = false;
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [u]);
    const r = await c.query(t, p);
    await c.query(`release savepoint ${s}`);
    return r;
  } catch (e) { failed = true; await c.query(`rollback to savepoint ${s}`); throw e; }
  finally { if (!failed) await c.query("reset role"); }
};
const attempt = async (u, t, p = []) => {
  try { return { ok: true, r: await as(u, t, p) }; }
  catch (e) { return { ok: false, code: e.code, msg: (e.message ?? "").split("\n")[0] }; }
};
const newUser = async (n) => {
  const u = randomUUID();
  await root("insert into auth.users (id,email) values ($1,$2)", [u, `${n}.${tag}@test.local`]);
  return u;
};
const join = async (u, key) => {
  const mid = (await q1("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, u])).id;
  const rid = (await q1("select id from public.roles where school_id=$1 and key=$2", [S, key])).id;
  await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mid, rid]);
};
/** Money dated before today must explain itself (S2-055), exactly as the app's own operators do. */
const backdated = async (fn) => {
  await root("select set_config('app.money_backdate_reason','cycle 15 fixture, entered late', true)");
  try { return await fn(); } finally { await root("select set_config('app.money_backdate_reason','', true)"); }
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "acct", "head"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,'primary','Dar','Kin','0700','a@t.local','standard',14) s",
    [U.platform, `Cycle 15 ${tag}`, `c15-${tag}`])).rows[0].s;
  for (const [u, k] of [[U.owner, "school_owner"], [U.acct, "accountant"], [U.head, "headmaster"]]) await join(u, k);

  YEAR = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  TERM = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'Term 1',1,'2026-01-05','2026-04-01') returning id", [S, YEAR])).rows[0].id;
  CLASS = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).rows[0].id;
  PUPIL = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Reversal','Pupil','male','2015-01-01') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on) values ($1,$2,$3,$4,'2026-01-05')", [S, PUPIL, YEAR, CLASS]);

  const cat = (await as(U.acct, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).rows[0].id;
  const fs = (await as(U.acct, "insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,'Std 1') returning id", [S, YEAR])).rows[0].id;
  await as(U.acct, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount) values ($1,$2,$3,100000)", [S, fs, cat]);
  await as(U.acct, "select public.generate_invoices($1,$2,$3,null,'2026-03-01')", [S, fs, TERM]);
  INVOICE = (await q1("select id from public.invoices where school_id=$1", [S])).id;
  PAYMENT = await backdated(async () => (await as(U.acct,
    "select public.record_payment($1,$2,'40000','cash','CASH-1','2026-02-10','Payer',gen_random_uuid()::text) p",
    [S, PUPIL])).rows[0].p);
});

after(async () => { await c.query("rollback"); await c.end(); });

const balance = async () => q1(
  "select balance::text b, paid_amount::text paid, payment_status s from public.invoice_balances where school_id=$1", [S]);
const plan = (u = U.acct) => attempt(u, "select public.create_installment_plan($1,$2,2,'2026-03-15')", [S, INVOICE]);

describe("S6-19 a reversed payment must not freeze the invoice it once paid", () => {
  test("S6C19-1 the payment really was allocated, and the plan is refused while the money is held", async () => {
    // the flag must be raised for a real reason before the test proves it is cleared
    assert.equal((await q1("select count(*)::int n from public.payment_allocations where school_id=$1 and invoice_id=$2", [S, INVOICE])).n, 1,
      "the fixture must have an allocation, or the rest of this file proves nothing");
    const b = await balance();
    assert.deepEqual([b.b, b.paid], ["60000.00", "40000.00"], "a 40,000 part-payment leaves 60,000");
    const r = await plan();
    assert.equal(r.ok, false, "a plan must not be built while money is genuinely allocated");
    assert.equal(r.code, "22023");
    assert.match(r.msg, /already allocated/);
  });

  test("S6C19-2 reverting the payment returns the invoice to unpaid", async () => {
    const r = await as(U.head, "select public.reverse_payment($1,$2,'reversal','cheque bounced')", [S, PAYMENT]);
    assert.equal(r.rowCount, 1);
    const b = await balance();
    assert.equal(b.b, "100000.00", "the full balance is outstanding again");
    assert.equal(b.paid, "0", "nothing is reported as received");
    assert.equal((await q1("select status from public.payments where id=$1", [PAYMENT])).status, "reversed");
  });

  test("S6C19-3 the reversed payment's allocation is still there, which is what used to freeze the invoice", async () => {
    // Not asserted as desirable — asserted as the PRECONDITION the guards must see through.
    assert.equal((await q1("select count(*)::int n from public.payment_allocations where school_id=$1 and invoice_id=$2", [S, INVOICE])).n, 1,
      "reverse_payment leaves the allocation; the guards must ask about the payment's status");
  });

  test("S6C19-4 an installment plan can be built again once the money is gone", async () => {
    const r = await plan();
    assert.equal(r.ok, true, `the school must be able to plan a 100% outstanding invoice (got ${r.code} ${r.msg})`);
    assert.equal((await q1("select count(*)::int n from public.installment_schedules where school_id=$1 and invoice_id=$2", [S, INVOICE])).n, 2);
    // and it divides the WHOLE amount, because nothing has been paid
    const total = (await q1("select sum(amount)::text t from public.installment_schedules where school_id=$1 and invoice_id=$2", [S, INVOICE])).t;
    assert.equal(total, "100000.00");
  });

  test("S6C19-5 the plan can be cancelled again, for the same reason", async () => {
    const r = await attempt(U.acct, "select public.cancel_installment_plan($1,$2)", [S, INVOICE]);
    assert.equal(r.ok, true, `a plan holding no money must not be frozen (got ${r.code} ${r.msg})`);
    assert.equal((await q1("select count(*)::int n from public.installment_schedules where school_id=$1 and invoice_id=$2", [S, INVOICE])).n, 0);
  });

  test("S6C19-6 the guard still refuses once fresh money is allocated", async () => {
    await backdated(async () => as(U.acct,
      "select public.record_payment($1,$2,'60000','cash','CASH-2','2026-02-11','Payer',gen_random_uuid()::text) p",
      [S, PUPIL]));
    const r = await plan();
    assert.equal(r.ok, false, "money that really arrived must still stop a plan being rebuilt");
    assert.equal(r.code, "22023");
  });

  test("S6C19-7 the finance overview reports the loss once, not twice", async () => {
    // The exact queries the overview runs (src/dal/finance.ts): collected from the balance view,
    // reversed from the payment's own status. After the 60,000 payment, 40,000 is reversed and
    // 60,000 is held — and collected must be 60,000, not 100,000.
    const paid = (await q1(
      `select coalesce(sum(balance) filter (where status='issued'),0)::text outstanding,
              coalesce(sum(paid_amount) filter (where status='issued'),0)::text collected
         from public.invoice_balances where school_id=$1`, [S]));
    const pay = await q1(
      `select coalesce(sum(amount) filter (where status='confirmed'),0)::text confirmed,
              coalesce(sum(amount) filter (where status='reversed'),0)::text reversed
         from public.payments where school_id=$1`, [S]);
    assert.deepEqual([paid.collected, paid.outstanding], ["60000.00", "40000.00"]);
    assert.deepEqual([pay.confirmed, pay.reversed], ["60000.00", "40000.00"]);
    assert.equal(Number(paid.collected) + Number(pay.reversed), 100000,
      "collected plus reversed must equal everything the school ever took in, with no double count");
  });
});
