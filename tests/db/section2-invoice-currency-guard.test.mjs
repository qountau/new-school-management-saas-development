// SECTION 2 — E: money integrity. An invoice and a payment must be in the school's
// currency, and an unallocatable payment must say WHY (S2-044).
//
// THE DEFECT
// ----------
// S2-043 stopped the settings UPDATE from changing a load-bearing currency. It did not
// stop the money path: nothing compared an invoice's currency with the school's, so any
// caller supplying a literal currency created a mixed-currency ledger.
//
// Measured before the fix, school on TZS, one invoice inserted as USD for 100.00:
//     invoice inserted in USD while school is TZS: true
//     outstanding invoices: [{"currency":"USD","b":"100.00"}]
//     payment of 100 (the exact outstanding amount) -> accepted? no:
//       22023: Payment exceeds the outstanding balance by 100.00
//
// Two defects in one observation: the mixed ledger was accepted at all, and the payment
// error blamed the amount when the amount was exactly right.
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

async function attempt(fn) {
  await c.query("savepoint a");
  try {
    const r = await fn();
    await c.query("release savepoint a");
    return { ok: true, r };
  } catch (e) {
    await c.query("rollback to savepoint a");
    return { ok: false, e };
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Mixed ${tag}`, `mixed-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency = 'TZS' where school_id = $1", [S]);
  year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
  student = (await q1(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
     values ($1,'Mixed','Pupil','female','2018-01-01') returning id`, [S])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-044 the fee ledger cannot be mixed-currency", () => {
  test("an invoice supplied in the wrong currency is stored in the school's currency", async () => {
    // Forced rather than refused: every existing INSERT site already passes the right
    // currency, so a stricter check would only break a caller that is already wrong.
    const r = await attempt(() => root(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'USD',100,current_date,current_date + 30,'issued') returning id, currency`,
      [S, student, year, `MIX-${tag}`]));
    assert.equal(r.ok, true, "the insert must succeed rather than fail a billing run");
    assert.equal(r.r.rows[0].currency, "TZS",
      "the stored currency is the school's, whatever the caller supplied");
  });

  test("the outstanding balance is payable in the school's currency", async () => {
    // Before the fix the invoice stayed USD and this exact payment was rejected with
    // "Payment exceeds the outstanding balance by 100.00".
    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,100,'cash',null,current_date,'Payer',$3,$4) p",
      [S, student, `ik-mix-${tag}`, null]));
    assert.equal(r.ok, true, "a payment for the exact outstanding amount must be accepted");
    const bal = await q1(
      `select balance::text b, currency from public.invoice_balances
        where school_id = $1 and student_id = $2`, [S, student]);
    assert.equal(bal.b, "0.00");
    assert.equal(bal.currency, "TZS");
  });

  test("a payment in another currency is still RECORDED, so real money is never lost", async () => {
    // This test replaces an earlier draft's assertion and is the most important one in
    // the file, because the first version of S2-044 got it wrong.
    //
    // I originally added a trigger refusing any payment whose currency differed from the
    // school's. `unmatched-payments.test.mjs` immediately went red on eight tests, and
    // it was right: money that really arrived in another currency must still be
    // RECORDED. That is the S2-001/S2-015 rule this whole section exists to protect —
    // a real charge with no row is worse than a row that needs review.
    // public.unmatched_payments.reason already includes 'currency_mismatch' precisely so
    // such a payment can be parked, so refusing it contradicted the design.
    //
    // What must NOT happen is the payment being silently presented as settled against an
    // invoice in a different currency. The ledger must keep the two apart, which the
    // allocation filter already guarantees.
    const r = await attempt(() => root(
      `insert into public.payments (school_id,student_id,amount,currency,method,status,received_on,
                                    reference,idempotency_key,recorded_by)
       values ($1,$2,50,'USD','mobile_money','confirmed',current_date,$3,$4,$5) returning id, currency`,
      [S, student, `TX-mix-${tag}`, `ik-usd-${tag}`, U.owner]));
    assert.equal(r.ok, true, "a real charge in another currency must still be recordable");
    assert.equal(r.r.rows[0].currency, "USD", "the recorded currency is the money's real currency");

    // And it must not be treated as having settled anything in TZS.
    const allocations = await q1(
      "select count(*)::int n from public.payment_allocations where school_id = $1 and payment_id = $2",
      [S, r.r.rows[0].id]);
    assert.equal(allocations.n, 0, "a differently denominated payment is not allocated silently");
  });

  test("the payment error names a currency mismatch instead of blaming the amount", async () => {
    // Build the mismatch directly (bypassing the invoice trigger by writing the column
    // the trigger would have corrected), then ask for a payment. The old code said the
    // payment exceeded the balance, which was false.
    const stu2 = (await q1(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
       values ($1,'Mismatch','Pupil','male','2018-01-01') returning id`, [S])).id;
    await root("alter table public.invoices disable trigger invoices_set_school_currency");
    const inv2 = (await root(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'USD',100,current_date,current_date + 30,'issued') returning id`,
      [S, stu2, year, `MIS-${tag}`])).rows[0].id;
    await root("alter table public.invoices enable trigger invoices_set_school_currency");
    assert.equal((await q1("select currency from public.invoices where id = $1", [inv2])).currency, "USD",
      "precondition: the row is genuinely in the wrong currency");

    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,100,'cash',null,current_date,'Payer',$3,$4) p",
      [S, stu2, `ik-mis-${tag}`, null]));

    assert.equal(r.ok, false, "the payment still cannot be allocated");
    assert.match(r.e.message, /none is in the school's currency/i,
      "the message must name the currency, not the amount");
    assert.doesNotMatch(r.e.message, /exceeds the outstanding balance/i,
      "the misleading message must be gone for this case");
    assert.match(r.e.hint, /not an over-payment/i);
  });

  test("an ordinary over-payment still reports as an over-payment", async () => {
    // The diagnosis must not swallow the real cause. Pay 200 against 100 outstanding.
    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,200,'cash',null,current_date,'Payer',$3,$4) p",
      [S, student, `ik-over-${tag}`, null]));
    // The student's invoice is settled, so 200 has nothing to allocate to: the message
    // should be the plain over-payment one (no currency mismatch exists here).
    assert.equal(r.ok, false);
    assert.match(r.e.message, /exceeds the outstanding balance/i,
      "with no currency mismatch the original, accurate message must be preserved");
  });
});
