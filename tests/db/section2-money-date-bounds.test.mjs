// SECTION 2 — A/D: fees, payments and expenses. Money could be dated into the future, so
// the period it was booked in was chosen by whoever typed it (S2-054).
//
// THE DEFECT
// ----------
// `_record_payment_capped` wrote `coalesce(p_received_on, current_date)` with NO bound on
// p_received_on, and `expenses.incurred_on` had no bound either. The date IS the accounting
// period here — the finance dashboard sums
//
//     payments where received_on = today
//     payments where date_trunc('month', received_on) = date_trunc('month', today)
//     expenses where date_trunc('month', incurred_on) = date_trunc('month', today)
//
// and there is no period-close table anywhere in the schema, so the date is the only
// control there is. Measured on a fresh migrated database, a cashier recording
// 900,000 in cash with `p_received_on => '2027-12-31'`:
//
//     call                                          -> ACCEPTED
//     report for `received_on <= today`             -> 0
//     invoice_balances.paid_amount for the invoice  -> 900000
//
// Pocket the cash, book the receipt for next year, and this month's cash report says
// nothing was taken while the parent's receipt and the child's balance say the fees are
// paid in full. The same trick buries an expense in a later month, or resurrects one in
// a closed month. It is one-sided: the school loses the money, the ledger looks correct.
//
// THE FIX
// -------
// A trigger on `payments` (received_on) and `expenses` (incurred_on) refuses a future date
// and a date before the school's accounting begins, evaluated in the school's timezone
// (S2-026). The trigger, not only the RPC, because `authenticated` may INSERT into
// `payments` directly. The RPC raises its own 22023 first so the UI can show a field error.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S, year, student, category;

const root = (t, p = []) => c.query(t, p);
const q1 = async (t, p = []) => (await c.query(t, p)).rows[0];
// `date` columns come back as JS Dates (pg parses type 1082 before src/lib/db.ts runs in a
// test process), so ask the database for the text form.
const localToday = async () =>
  (await q1("select ((now() at time zone 'Africa/Dar_es_Salaam')::date)::text d")).d;
const tomorrow = async () =>
  (await q1("select (((now() at time zone 'Africa/Dar_es_Salaam')::date) + 1)::text d")).d;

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

const newInvoice = async (amount = 900000) =>
  (await root(
    `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                  currency,total_amount,issued_on,due_on,status)
     values ($1,$2,$3,$4,'TZS',$5,current_date,current_date + 30,'issued') returning id`,
    [S, student, year, `DT-${randomUUID().slice(0, 10)}`, amount])).rows[0].id;

const record = (invoice, date, amount = 900000, key = `dt-${randomUUID().slice(0, 10)}`) =>
  as(U.owner,
    "select public.record_payment($1,$2,$3,'cash',null,$4::date,'Payer',$5,$6)",
    [S, student, amount, date, key, invoice]);

/** S2-055: a payment dated before today is a late entry and must name its reason. */
const recordLate = (invoice, date, reason, amount = 900000) =>
  as(U.owner, "select set_config('app.money_backdate_reason', $1, true)", [reason]).then(() =>
    as(U.owner,
      "select public.record_payment($1,$2,$3,'cash',null,$4::date,'Payer',$5,$6)",
      [S, student, amount, date, `dt-${randomUUID().slice(0, 10)}`, invoice]));

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Dates ${tag}`, `dates-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency = 'TZS' where school_id = $1", [S]);
  // A school that joined in December still has its academic year beginning in January:
  // that is the lower bound for its money, not the day the row was created.
  year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
  student = (await q1(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
     values ($1,'Date','Pupil','male','2018-01-01') returning id`, [S])).id;
  category = (await q1(
    "insert into public.expense_categories (school_id,name) values ($1,'Consumables') returning id",
    [S])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-054 money cannot be dated outside its period", () => {
  test("a payment dated tomorrow is refused", async () => {
    const inv = await newInvoice();
    const e = await record(inv, await tomorrow()).then(() => null, (err) => err);
    assert.ok(e, "tomorrow's date must not be accepted for money received today");
    assert.equal(e.code, "22023");
    assert.match(e.message, /future/i);

    const n = await q1(
      "select count(*) n from public.payments where school_id=$1 and received_on > (now() at time zone 'Africa/Dar_es_Salaam')::date",
      [S]);
    assert.equal(n.n, "0", "no payment may be booked after today");
  });

  test("the RPC refuses a date in the future with a field-level message", async () => {
    const inv = await newInvoice();
    const e = await record(inv, "2027-12-31").then(() => null, (err) => err);
    assert.ok(e, "a payment dated next year must not be recordable");
    assert.equal(e.code, "22023");
    assert.match(e.message, /cannot be dated in the future/i);

    // And nothing was written: the refusal happens before the insert.
    assert.equal(
      (await q1("select count(*) n from public.payments where school_id=$1 and received_on='2027-12-31'", [S])).n,
      "0");
  });

  test("a payment dated before the school's accounting began is refused", async () => {
    const inv = await newInvoice();
    // Even WITH a reason: the accounting lower bound is not something a sentence can waive.
    const e = await recordLate(inv, "2019-01-01", "opening balances").then(() => null, (err) => err);
    assert.ok(e, "a payment dated before the academic year must not be recordable");
    assert.equal(e.code, "22023");
    assert.match(e.message, /before this school's accounting begins/i);
    assert.doesNotMatch(e.message, /needs a reason/i, "the reason rule must not mask the lower bound");
  });

  test("the bound is the academic year, not the day the school row was created", async () => {
    // The school is created today but its year began on 2026-01-01: backfilling January
    // must still work. This is the false positive that a naive `created_at` bound caused.
    const inv = await newInvoice();
    const r = (await recordLate(inv, "2026-01-15", "fees collected before the system went live", 900000)).rows[0];
    assert.ok(r, "a date inside the school's own academic year must still be accepted");
    const p = await q1(
      `select received_on::text d from public.payments
        where school_id=$1 and received_on = '2026-01-15' order by created_at desc limit 1`, [S]);
    assert.equal(p.d, "2026-01-15", "the backfilled date is stored exactly as entered");
  });

  test("a same-day payment still settles the invoice, dated today", async () => {
    const inv = await newInvoice();
    const today = await localToday();
    await record(inv, today, 900000);
    const r = await q1(
      `select p.received_on::text d, b.paid_amount
         from public.invoice_balances b
         join public.payment_allocations pa
           on pa.school_id = b.school_id and pa.invoice_id = b.invoice_id
         join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
        where b.invoice_id = $1 and p.status = 'confirmed'`, [inv]);
    assert.equal(r.d, today, "today is still an acceptable date");
    assert.equal(r.paid_amount, "900000.00", "a same-day payment still settles the balance");
  });

  test("the period report and the child's balance agree once the date is bounded", async () => {
    // The invariant the defect broke: money in the period report must equal money credited
    // to invoices. With a future date the two disagreed by the whole payment.
    const r = await q1(
      `select
         (select coalesce(sum(amount),0) from public.payments
           where school_id=$1 and status='confirmed'
             and received_on <= (now() at time zone 'Africa/Dar_es_Salaam')::date) received,
         (select coalesce(sum(pa.amount),0) from public.payment_allocations pa
            join public.payments p on p.school_id=pa.school_id and p.id=pa.payment_id
           where pa.school_id=$1 and p.status='confirmed') credited`, [S]);
    assert.equal(r.received, r.credited, "no confirmed money may sit outside the period it was booked in");
  });

  test("the RPC is the only door into payments, and the guard is wired to both tables", async () => {
    // The date bound on payments lives in a trigger for the case where a future service
    // path writes the table directly. Today `authenticated` cannot: INSERT is not granted,
    // so no request can sidestep `_record_payment_capped`. Both facts are asserted so that
    // granting INSERT later without noticing this guard is a test failure, not a silent hole.
    const priv = await q1(
      `select has_table_privilege('authenticated','public.payments','INSERT') i`);
    assert.equal(priv.i, false, "the app role must not insert payments directly");

    for (const t of ["payments", "expenses"]) {
      const trg = await q1(
        `select count(*) n from pg_trigger
          where tgrelid = $1::regclass and not tgisinternal
            and tgname = '${t}_date_not_in_future'`, [`public.${t}`]);
      assert.equal(trg.n, "1", `${t} must carry the period bound even for owner writes`);
    }
  });

  test("an expense cannot be dated in the future or before the accounting began", async () => {
    const ins = (d, reason = null) => {
      const run = () => as(U.owner,
        `insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on)
         values ($1,$2,'Ream of paper',75000,'TZS',$3::date)`,
        [S, category, d]);
      return reason === null ? run()
        : as(U.owner, "select set_config('app.money_backdate_reason', $1, true)", [reason]).then(run);
    };

    const fwd = await ins("2036-01-01").then(() => null, (err) => err);
    assert.ok(fwd, "an expense dated in the future must be refused");
    assert.equal(fwd.code, "22023");
    assert.match(fwd.message, /future date/i);

    const back = await ins("2019-01-01", "opening balances").then(() => null, (err) => err);
    assert.ok(back, "an expense dated before the academic year must be refused");
    assert.match(back.message, /accounting begins/i);

    const ok = await ins(await localToday()).then(() => true, () => false);
    assert.equal(ok, true, "a same-day expense is still recordable");
  });
});
