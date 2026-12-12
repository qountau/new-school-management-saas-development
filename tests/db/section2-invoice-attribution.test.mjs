// SECTION 2 — F/G: invoice attribution.
//
// S2-019. _invoice_engine() is reached from two different callers:
//   * the human path (generate_invoices / generate_term_invoices) where auth.uid()
//     is the acting user, and
//   * the cron path (run_auto_invoicing -> generate_term_invoices_core ->
//     generate_invoices_core), invoked by /api/cron/invoices under
//     maintenance_service with NO request identity.
//
// invoices.created_by is nullable and defaults to auth.uid(). The human path
// therefore worked, but the cron path silently wrote NULL: every automatically
// generated invoice had no author, so "who billed this family?" was unanswerable
// for all automated billing. Nothing raised — the row simply had created_by NULL.
//
// The fix is coalesce(auth.uid(), platform_automation_actor()). The critical
// protected behaviour is that the HUMAN path still records the real user, which
// these tests assert before asserting the automation attribution.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S;
let year;
let struct;

const root = (t, p = []) => c.query(t, p);

// Authenticated request, mirroring the app's withUser path.
const as = async (user, text, params = []) => {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    await c.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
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
};

// The cron path: maintenance_service, deliberately with NO identity claim.
const asCron = async (text, params = []) => {
  await c.query("savepoint w");
  try {
    await c.query("set local role maintenance_service");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
    const r = await c.query(text, params);
    await c.query("release savepoint w");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint w");
    throw e;
  } finally {
    await c.query("reset role");
  }
};

const newUser = async (name) => {
  const id = randomUUID();
  await root("insert into auth.users (id, email) values ($1, $2)", [id, `${name}.${tag}@test.local`]);
  await root("insert into public.profiles (id, full_name) values ($1, $2) on conflict do nothing", [id, name]);
  return id;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  await root("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");
  U.owner = await newUser("owner");

  // register_school makes the caller the owner, which is what the human
  // generate_invoices path needs (it checks the finance permission).
  S = (await as(U.owner, "select public.register_school($1, $2, 'primary') id",
    [`Attribution ${tag}`, `attr-${tag}`])).rows[0].id;

  // The academic year is deliberately RELATIVE, not pinned to a calendar year. A fixed window
  // ('2026-01-01'..'2026-12-31') combined with the relative term window below silently became
  // invalid on 2026-12-12: `current_date + 20` crossed into 2027 and the terms guard correctly
  // raised "term must fall within its academic year". That was a rotted fixture reporting itself as
  // a product failure, not a defect. A rolling window keeps the term inside the year forever, and
  // the guard below fails loudly if that ever stops being true.
  year = (await root(
    `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
     values ($1, 'rolling', current_date - interval '1 year', current_date + interval '1 year', true)
     returning id`, [S])).rows[0].id;
  const cls = (await root(
    "insert into public.classes (school_id, name, level_group) values ($1, 'P1', 'primary') returning id",
    [S])).rows[0].id;
  const student = (await root(
    `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
     values ($1, 'Neema', 'Peter', 'female', '2018-01-01') returning id`, [S])).rows[0].id;
  await root(
    `insert into public.student_enrollments (school_id, student_id, academic_year_id, class_id, status)
     values ($1, $2, $3, $4, 'enrolled')`, [S, student, year, cls]);
  const cat = (await root(
    "insert into public.fee_categories (school_id, name) values ($1, 'Tuition') returning id", [S])).rows[0].id;
  struct = (await root(
    `insert into public.fee_structures (school_id, academic_year_id, name)
     values ($1, $2, 'Year 2026') returning id`, [S, year])).rows[0].id;
  await root(
    `insert into public.fee_items (school_id, fee_structure_id, fee_category_id, amount, effective_from)
     values ($1, $2, $3, 50000, current_date - 30)`, [S, struct, cat]);
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-019 invoice attribution", () => {
  test("the human path records the acting user (protected behaviour)", async () => {
    await as(U.owner, "select public.generate_invoices($1,$2,null,null,current_date + 5)", [S, struct]);
    const rows = (await root(
      "select created_by from public.invoices where school_id = $1", [S])).rows;
    assert.equal(rows.length, 1, "the owner's billing created one invoice");
    assert.equal(rows[0].created_by, U.owner, "created_by is the acting user, not the automation actor");
  });

  test("the cron path records the automation actor instead of NULL", async () => {
    // Bill a second due date through the real cron entry point.
    const before = (await root(
      "select count(*)::int n from public.invoices where school_id = $1", [S])).rows[0].n;

    await root("update public.school_settings set auto_invoicing = true where school_id = $1", [S]);
    await root(
      `insert into public.terms (school_id, academic_year_id, name, term_number, starts_on, ends_on)
       values ($1, $2, 'Term 3', 3, current_date - 5, current_date + 20)`, [S, year]);
    // Self-check: the term window must sit inside the year, or this test is measuring the guard
    // rather than auto-invoicing.
    const within = (await root(
      `select ($1::date >= y.starts_on and $2::date <= y.ends_on) ok
       from public.academic_years y where y.id = $3`,
      [new Date(Date.now() - 5 * 864e5).toISOString().slice(0, 10),
       new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10), year])).rows[0];
    assert.equal(within.ok, true, "fixture precondition: the term must fall inside the academic year");

    const r = (await asCron("select public.run_auto_invoicing_tracked() r")).rows[0].r;
    assert.equal(typeof r, "object", "the cron job completed");

    const after = (await root(
      "select count(*)::int n from public.invoices where school_id = $1", [S])).rows[0].n;
    assert.equal(after, before + 1, "auto-invoicing created exactly one invoice");

    const newest = (await root(
      `select invoice_number, created_by from public.invoices
        where school_id = $1 order by created_at desc, invoice_number desc limit 1`, [S])).rows[0];
    const actor = (await root("select public.platform_automation_actor() a")).rows[0].a;
    assert.notEqual(newest.created_by, null, "an automated invoice is no longer unattributed (S2-019)");
    assert.equal(newest.created_by, actor, "it is attributed to the automation identity");
  });

  test("every invoice for the school has an author", async () => {
    const orphans = (await root(
      "select count(*)::int n from public.invoices where school_id = $1 and created_by is null",
      [S])).rows[0].n;
    assert.equal(orphans, 0, "no invoice is left without created_by");
  });

  test("the human path still wins when an identity is present", async () => {
    // Guard against the fallback ever being applied unconditionally. Bill a
    // different student: the human path dedups by billing period, so the same
    // student would legitimately produce no second invoice.
    const cls = (await root(
      "select id from public.classes where school_id = $1 limit 1", [S])).rows[0].id;
    const other = (await root(
      `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
       values ($1, 'Juma', 'Ally', 'male', '2017-03-04') returning id`, [S])).rows[0].id;
    await root(
      `insert into public.student_enrollments (school_id, student_id, academic_year_id, class_id, status)
       values ($1, $2, $3, $4, 'enrolled')`, [S, other, year, cls]);

    await as(U.owner, "select public.generate_invoices($1,$2,null,$3,current_date + 11)", [S, struct, other]);
    // The cron already billed this student for the term, so the owner's run adds
    // a further invoice for a different due date; assert on the newest one.
    const rows = (await root(
      `select created_by from public.invoices
        where school_id = $1 and student_id = $2
        order by created_at desc, invoice_number desc limit 1`, [S, other])).rows;
    assert.equal(rows.length, 1, "the owner billed the second student");
    assert.equal(rows[0].created_by, U.owner, "auth.uid() takes precedence over the automation fallback");
  });
});
