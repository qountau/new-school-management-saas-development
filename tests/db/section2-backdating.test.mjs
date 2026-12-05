// SECTION 2 — A/D: backdated money rewrote a month that had already been reported, and
// nothing recorded that it was backdated (S2-055).
//
// THE DEFECT
// ----------
// S2-054 stopped money being dated in the FUTURE. The other half was left open on purpose
// ("no period close"), so the same cashier could simply go backwards:
//
//   record_payment(..., p_received_on => '2026-03-15', 900000, 'cash')  -> ACCEPTED
//   March 2026 report                                                    -> 900000
//   today's cash report                                                  -> 0
//   audit row for the insert: action='insert', metadata={}
//
// The school's March report now differs from the March report it already issued, the money
// is in no current period, and the audit trail says only "a payment was created" — not that
// it was created in December for a date two quarters earlier.
//
// THE FIX
// -------
// Money dated before the school's local today must be justified in words, the same contract
// every other correction already carries (`void_invoice`, `adjust_invoice`,
// `reverse_payment`). The reason is stored on the row and stated in the audit entry with
// `days_back`, so a past month can be explained from the month that changed. A same-day
// entry needs nothing, because that is the ordinary counter transaction.
//
// What is deliberately NOT done: refusing the write. A school must be able to enter
// Saturday's takings on Monday, and a school that migrates mid-year must be able to load its
// history. The control is disclosure, so there is no *silent* path.
//
// Also proved here (the "can the S2-054 guard be bypassed?" question):
//   * the date guard is SECURITY INVOKER, so `current_user` is the writing role even when a
//     SECURITY DEFINER function performs the insert;
//   * the guard is enforced through such a function: a definer insert of a future-dated
//     payment is still refused.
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
const localToday = async () =>
  (await q1("select ((now() at time zone 'Africa/Dar_es_Salaam')::date)::text d")).d;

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

/** Record a payment setting the late-entry reason on the same transaction, as the app does. */
async function asLate(reason, text, params = []) {
  await c.query("savepoint late");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [U.owner]);
    if (reason) await c.query("select set_config('app.money_backdate_reason', $1, true)", [reason]);
    const r = await c.query(text, params);
    await c.query("release savepoint late");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint late");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
    await c.query("select set_config('app.money_backdate_reason', '', true)");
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
    [S, student, year, `BD-${randomUUID().slice(0, 10)}`, amount])).rows[0].id;

const record = (invoice, date, key = `bd-${randomUUID().slice(0, 10)}`) =>
  "select public.record_payment($1,$2,900000,'cash',null,$3::date,'Payer',$4,$5) as p";
const args = (invoice, date, key) => [S, student, date, key, invoice];

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Backdate ${tag}`, `backdate-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency = 'TZS' where school_id = $1", [S]);
  year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
  student = (await q1(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
     values ($1,'Back','Pupil','male','2018-01-01') returning id`, [S])).id;
  category = (await q1(
    "insert into public.expense_categories (school_id,name) values ($1,'Consumables') returning id",
    [S])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-055 a late entry must say it is late", () => {
  test("a payment dated months back is refused unless it is explained", async () => {
    const inv = await newInvoice();
    const e = await asLate(null, record(inv, "2026-03-15"), args(inv, "2026-03-15", `bd-a-${tag}`))
      .then(() => null, (err) => err);
    assert.ok(e, "a backdated payment with no reason must not be recordable");
    assert.equal(e.code, "22023");
    assert.match(e.message, /needs a reason for the late entry/i);

    const n = await q1(
      "select count(*) n from public.payments where school_id=$1 and received_on='2026-03-15'", [S]);
    assert.equal(n.n, "0", "and nothing was written");
  });

  test("a same-day payment needs no reason at all", async () => {
    const inv = await newInvoice();
    const today = await localToday();
    const p = (await asLate(null, record(inv, today), args(inv, today, `bd-b-${tag}`))).rows[0].p;
    assert.ok(p, "the ordinary counter transaction must stay frictionless");
    const row = await q1("select backdate_reason from public.payments where id=$1", [p]);
    assert.equal(row.backdate_reason, null, "and it is not marked as late");
  });

  test("an explained late payment records the reason and states the gap in the audit log", async () => {
    const inv = await newInvoice();
    const p = (await asLate("collected at the bank on Saturday", record(inv, "2026-03-15"),
      args(inv, "2026-03-15", `bd-c-${tag}`))).rows[0].p;

    const row = await q1("select received_on::text d, backdate_reason from public.payments where id=$1", [p]);
    assert.equal(row.d, "2026-03-15");
    assert.equal(row.backdate_reason, "collected at the bank on Saturday");

    const audit = await q1(
      `select metadata from public.audit_logs
        where school_id=$1 and entity_type='payments' and entity_id=$2 and action='payments.backdated'`,
      [S, p]);
    assert.ok(audit, "the backdating must appear in the audit trail");
    assert.equal(audit.metadata.received_on, "2026-03-15");
    assert.equal(Number(audit.metadata.days_back) > 0, true, "the gap is recorded, not left to be inferred");
    assert.equal(audit.metadata.reason, "collected at the bank on Saturday");
  });

  test("the reason cannot leak to the next request on a pooled connection", async () => {
    // The setting is transaction-local; a leaked value would justify someone else's payment.
    await asLate("a reason for the first call", "select 1");
    const inv = await newInvoice();
    const e = await asLate(null, record(inv, "2026-03-15"), args(inv, "2026-03-15", `bd-d-${tag}`))
      .then(() => null, (err) => err);
    assert.ok(e, "the next late entry still needs its own reason");
    assert.match(e.message, /needs a reason/i);
  });

  test("a reason given for a same-day payment is not stored (it would mislead the report)", async () => {
    const inv = await newInvoice();
    const today = await localToday();
    const p = (await asLate("irrelevant note", record(inv, today), args(inv, today, `bd-e-${tag}`))).rows[0].p;
    const row = await q1("select backdate_reason from public.payments where id=$1", [p]);
    assert.equal(row.backdate_reason, null);
  });

  test("a backdated expense is refused unless explained, and kept when it is", async () => {
    const ins = `insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on)
                 values ($1,$2,'Ream of paper',75000,'TZS','2026-03-10'::date)`;
    const e = await asLate(null, ins, [S, category]).then(() => null, (err) => err);
    assert.ok(e, "a backdated expense with no reason must not be recordable");
    assert.equal(e.code, "22023");
    assert.match(e.message, /needs a reason for the late entry/i);

    await asLate("receipt arrived from the supplier", ins, [S, category]);
    const row = await q1(
      "select backdate_reason from public.expenses where school_id=$1 and incurred_on='2026-03-10'", [S]);
    assert.equal(row.backdate_reason, "receipt arrived from the supplier");
  });

  test("the period report can now be explained from the month that changed", async () => {
    // The invariant the defect broke: a change to a past month is visible in that month,
    // not only in the row's created_at.
    const r = await q1(
      `select
         (select coalesce(sum(amount),0) from public.payments
           where school_id=$1 and received_on between '2026-03-01' and '2026-03-31') march_total,
         (select count(*) from public.payments
           where school_id=$1 and received_on between '2026-03-01' and '2026-03-31'
             and backdate_reason is not null) march_explained`, [S]);
    assert.ok(Number(r.march_total) > 0, "March has money booked into it");
    assert.ok(Number(r.march_explained) > 0, "and every one of those late entries says why");
  });
});

describe("S2-054 the date guard cannot be side-stepped by another function", () => {
  test("the guard sees the writing role, not the definer function's owner", async () => {
    const r = await q1(
      `select p.prosecdef, p.prosrc from pg_proc p
        where p.proname = 'money_date_not_after_today'`);
    assert.ok(r, "the guard function must exist");
    assert.equal(r.prosecdef, false,
      "a definer guard would answer for the owner, not for the caller");
    assert.match(r.prosrc, /current_user|session_user/);
  });

  test("a SECURITY DEFINER function still cannot write a future-dated payment", async () => {
    // The shape of the platform's own write paths: a definer function inserting on the
    // caller's behalf. If the guard were definer too, `current_user` would be the owner and
    // the check would depend on the owner's memberships rather than the writer's.
    await root(`
      create or replace function public.s2_055_probe_definer(p_school uuid, p_student uuid, p_on date)
      returns uuid language plpgsql security definer set search_path to '' as $f$
      declare v uuid;
      begin
        insert into public.payments (school_id,student_id,amount,currency,method,status,received_on,
                                     reference,idempotency_key,recorded_by)
        values (p_school,p_student,1000,'TZS','cash','confirmed',p_on,'PROBE-'||gen_random_uuid(),
                'probe-'||gen_random_uuid(),auth.uid())
        returning id into v;
        return v;
      end $f$;`);
    await root("grant execute on function public.s2_055_probe_definer(uuid,uuid,date) to authenticated");
    try {
      const e = await as(U.owner, "select public.s2_055_probe_definer($1,$2,'2031-01-01'::date)", [S, student])
        .then(() => null, (err) => err);
      assert.ok(e, "a definer write of a future date must still be refused");
      assert.equal(e.code, "22023");
      assert.match(e.message, /future date/i);

      const ok = await as(U.owner, "select public.s2_055_probe_definer($1,$2,current_date)", [S, student])
        .then(() => true, () => false);
      assert.equal(ok, true, "and an ordinary today-dated definer write still works");
    } finally {
      await root("drop function if exists public.s2_055_probe_definer(uuid,uuid,date)");
    }
  });
});
