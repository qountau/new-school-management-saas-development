// SECTION 2 — E: money integrity. School currency is derived and stamped onto
// append-only money rows, so it must not change once those rows exist (S2-043).
//
// THE DEFECT
// ----------
// Every money-writing function reads the school's currency at call time:
//     select currency into v_currency from public.school_settings where school_id = p_school;
// and public.invoice_balances carries that same column forward. But `authenticated`
// holds a COLUMN-LEVEL UPDATE grant on school_settings.currency, and the row policy
// (school_settings_update -> has_permission(school_id,'settings.manage')) lets a school
// owner use it. So an owner could change TZS to USD by issuing an UPDATE — no privilege
// escalation, no unusual call.
//
// Measured before the fix, with one issued invoice for 100000.00 TZS:
//     school currency = USD; invoice currency = TZS
//     record_payment's currency filter (USD) matches 0 invoice(s)
//     full-amount payment -> 22023 "Payment exceeds the outstanding balance by 100000.00"
//
// The invoice became unpayable AND the error blamed the amount, which was correct. The
// misleading message is the part that makes this expensive to diagnose.
//
// These tests pin the guard's FOUR behaviours, because a guard that is too eager would
// break onboarding (a new school must choose its currency) and a guard that is too lax
// is the original defect.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S;

const root = (t, p = []) => c.query(t, p);
const q1 = async (t, p = []) => (await c.query(t, p)).rows[0];

// Impersonate a real user under RLS, exactly as the application does.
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

// A savepoint around a statement that is EXPECTED to fail, so the enclosing
// transaction stays usable (a raised exception aborts it otherwise).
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
    [U.owner, `Currency ${tag}`, `cur-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-043 the school currency cannot change once money exists", () => {
  test("a brand-new school with no money rows may still choose its currency", async () => {
    // Onboarding depends on this. A guard that blocked it would break every new school,
    // which is why the fix cannot be a blanket immutability rule.
    const before = (await q1("select currency from public.school_settings where school_id = $1", [S])).currency;
    const r = await attempt(() => as(U.owner,
      "update public.school_settings set currency = 'KES' where school_id = $1", [S]));
    assert.equal(r.ok, true, "a school that has never billed anything must be able to pick a currency");
    assert.equal((await q1("select currency from public.school_settings where school_id = $1", [S])).currency, "KES");
    assert.notEqual(before, "KES");
  });

  test("the owner's ordinary settings save still works (it never writes currency)", async () => {
    // update_school_settings touches language, date format, admission prefix and the
    // student portal only. The trigger is `of currency`, so these saves must be untouched.
    const r = await attempt(() => as(U.owner,
      "select public.update_school_settings($1,'sw','dd/MM/yyyy','ADM',true)", [S]));
    assert.equal(r.ok, true, "a normal settings save must not be caught by the currency guard");
  });

  test("one issued invoice locks the currency, and the refusal names the real reason", async () => {
    const year = (await q1(
      `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
       values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
    const stu = (await q1(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
       values ($1,'Currency','Pupil','female','2018-01-01') returning id`, [S])).id;
    await root(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'KES',100000,current_date,current_date + 30,'issued')`,
      [S, stu, year, `CUR-${tag}`]);

    const r = await attempt(() => as(U.owner,
      "update public.school_settings set currency = 'USD' where school_id = $1", [S]));

    assert.equal(r.ok, false, "the currency change must be refused once an invoice exists");
    assert.equal(r.e.code, "42501");
    // The message must point at the currency, not at the amount. This is the defect's
    // worst symptom: the payment path blames the balance for a currency mismatch.
    assert.match(r.e.message, /currency cannot be changed/i);
    assert.match(r.e.message, /KES/);
    assert.match(r.e.message, /USD/);
    assert.match(r.e.message, /denominated in/i);
    assert.ok(r.e.hint && /never rewritten/i.test(r.e.hint),
      "the hint must tell the owner that existing rows are not rewritten");

    assert.equal((await q1("select currency from public.school_settings where school_id = $1", [S])).currency,
      "KES", "the setting is unchanged after a refused attempt");
  });

  test("the invoice stays payable: a full-amount payment still finds it", async () => {
    // The whole point of the guard. Before the fix this exact call failed with
    // "Payment exceeds the outstanding balance by 100000.00" because the currency
    // filter matched nothing.
    const stu = (await q1("select id from public.students where school_id = $1", [S])).id;
    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,100000,'cash',null,current_date,'Payer',$3,$4) p",
      [S, stu, `ik-cur-${tag}`, null]));
    assert.equal(r.ok, true, "an issued invoice remains payable in the school's own currency");
    const bal = (await q1(
      `select balance::text b, currency from public.invoice_balances
        where school_id = $1 and student_id = $2`, [S, stu]));
    assert.equal(bal.currency, "KES", "the ledger still reports the invoice's own currency");
    assert.equal(bal.b, "0.00", "the payment settled the invoice");
  });

  test("an expense alone also locks the currency", async () => {
    // Not just invoices and payments: any money row denominated in the old currency
    // makes the setting load-bearing.
    const s2 = (await as(U.platform,
      "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
      [U.owner, `Expense ${tag}`, `exp-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
    const cat = (await q1(
      "insert into public.expense_categories (school_id,name) values ($1,$2) returning id",
      [s2, `Supplies-${tag}`])).id;
    await root(
      `insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on,status,recorded_by,approved_by,approved_at)
       values ($1,$2,'Chalk',5000,'TZS',current_date,'approved',$3,$3,now())`, [s2, cat, U.owner]);

    const r = await attempt(() => root(
      "update public.school_settings set currency = 'KES' where school_id = $1", [s2]));
    assert.equal(r.ok, false, "an expense denominated in the old currency must also lock it");
    assert.equal(r.e.code, "42501");
  });

  test("re-writing the same currency is a no-op and always allowed", async () => {
    // The trigger fires `of currency` regardless of value, so the guard must compare.
    // A settings form that posts the unchanged value must never fail.
    const r = await attempt(() => root(
      "update public.school_settings set currency = 'KES' where school_id = $1", [S]));
    assert.equal(r.ok, true, "posting the current value must not be treated as a change");
  });

  test("the guard holds for an operator connection, not just the owner login", async () => {
    // A revoke-only fix would be bypassed by any definer function or operator session.
    // The trigger is where the invariant lives, so it must fire for every caller.
    const r = await attempt(() => root(
      "update public.school_settings set currency = 'USD' where school_id = $1", [S]));
    assert.equal(r.ok, false, "the guard is not bypassable by connecting as the owner role");
    assert.equal(r.e.code, "42501");
  });
});
