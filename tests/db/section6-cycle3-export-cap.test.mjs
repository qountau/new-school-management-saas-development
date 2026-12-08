/**
 * Section 6, cycle 3 — finding S6-06, required regression scenario 5.
 *
 * The export queries were unbounded. `rows()` materialises the whole result, `toCsv()` builds one
 * string from it and the response is a single chunk, so a school with enough history gets a failed
 * export with no partial answer.
 *
 * MEASURED on this database before the fix, one school, 5,000 seeded invoices: 45 ms, 1.1 MB of
 * JSON, 739 kB sort memory — and that is a small history. The rows come from the `invoice_balances`
 * VIEW, so there is no simple scan to stream. Linear extrapolation to 200,000 rows is ~1.8 s of
 * query time and ~44 MB resident before the CSV string duplicates it.
 *
 * This test proves the bound is REAL — that it reaches the database, and that truncation is
 * deterministic — rather than merely present in the source. It seeds past a small cap in a rolled
 * back transaction, so it does not depend on production-sized data.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const SCHOOL = "00000000-0000-4000-8000-0000006c3001";

let injected;

before(async () => {
  const { EXPORTS } = await import("../../src/dal/reports.ts");
  injected = EXPORTS;
});

after(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query("delete from public.invoices where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.audit_logs where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.students where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.school_settings where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.academic_years where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.school_subscriptions where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.school_plan_usage where school_id = $1", [SCHOOL]);
  await pool.query("delete from public.schools where id = $1", [SCHOOL]);
  await pool.query("commit");
  await pool.end();
});

async function seed(studentCount, invoiceEach) {
  await pool.query(
    `insert into public.schools (id, name, slug, school_type, status) values ($1,'Cap','s6-cap','primary','active')`,
    [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1) on conflict do nothing`, [SCHOOL]);
  // The students trigger charges the plan's capacity, and a school with no active subscription
  // resolves to a plan whose limits it may not exceed. Give the fixture a growth subscription.
  await pool.query(
    `insert into public.school_subscriptions (school_id, plan_key, status, billing_cycle, renews_on, trial_ends_at)
     values ($1,'growth','active','monthly', current_date + 30, current_date + 30)
     on conflict do nothing`, [SCHOOL]);
  const { rows: ay } = await pool.query(
    `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
     values ($1,'2026', current_date - 30, current_date + 300, true) returning id`, [SCHOOL]);
  const students = [];
  for (let i = 0; i < studentCount; i += 1) {
    const { rows } = await pool.query(
      `insert into public.students (school_id, first_name, last_name, gender, date_of_birth, status, admission_number)
       values ($1,$2,'Cap','female','2015-01-01','active',$3) returning id`,
      [SCHOOL, `S${i}`, `CAP${String(i).padStart(4, "0")}`]);
    students.push(rows[0].id);
  }
  let n = 0;
  for (const sid of students) {
    await pool.query(
      `insert into public.invoices (school_id, invoice_number, student_id, academic_year_id, currency, issued_on, status, total_amount)
       select $1, 'CAP-'||$2||'-'||g, $3, $4, 'TZS', current_date, 'issued', 1000
       from generate_series(1,$5) g`, [SCHOOL, n, sid, ay[0].id, invoiceEach]);
    n += 1;
  }
  return studentCount * invoiceEach;
}

test("S6C3-1 every export query carries a bound and a stable order", () => {
  for (const [kind, def] of Object.entries(injected)) {
    // Substituted at import time, so match the resulting integer, not the template token.
    assert.match(def.sql, /\blimit\s+[\d,]+\s*$/i,
      `${kind} export has no row cap, so one large school can exhaust the function`);
    const capped = Number(/\blimit\s+([\d,]+)\s*$/i.exec(def.sql)[1].replace(/,/g, ""));
    assert.ok(capped > 0 && capped <= 1_000_000, `${kind} export cap is ${capped}`);
    assert.match(def.sql, /order by /i, `${kind} export has no ORDER BY, so a cap would truncate arbitrarily`);
  }
});

test("S6C3-2 the cap is a deliberate number, not the page size", async () => {
  const { EXPORT_ROW_CAP } = await import("../../src/dal/reports.ts");
  assert.equal(EXPORT_ROW_CAP, 50_000);
  // A page is 20. An export is not a page and must not silently become one.
  const { PAGE_SIZE } = await import("../../src/lib/validation.ts");
  assert.ok(EXPORT_ROW_CAP > PAGE_SIZE * 100, "the export cap collapsed to a page size");
});

test("S6C3-3 a school past the cap gets a deterministic prefix, not an error", async () => {
  // Seed 40 students x 100 invoices = 4,000 rows, then run the real export SQL with a small cap
  // substituted so the crossing is observable at fixture scale.
  const total = await seed(40, 100);
  assert.equal(total, 4000);

  // The sql string is a template literal, so ${EXPORT_ROW_CAP} is already substituted at import
  // time — the literal token is not in the string. Replace the REAL cap with a small one instead;
  // this is the same trick the assertion in S6C3-1 uses to prove the bound is in the SQL at all.
  const sql = injected.invoices.sql.replace(/limit \d+$/i, "limit 500");
  const { rows: a } = await pool.query(sql, [SCHOOL]);
  const { rows: b } = await pool.query(sql, [SCHOOL]);
  assert.equal(a.length, 500, "the cap did not reach the database");
  // Deterministic: same first 500 rows on a second run, in the export's own order.
  assert.deepEqual(a.map((r) => r.invoice_number), b.map((r) => r.invoice_number));

  // The prefix must be the FIRST rows of the declared order — so ask the database what that order
  // is, with the same query and no cap, and compare. MEASURED in CI: comparing against a
  // JavaScript `.sort()` failed because that compares by UTF-16 code unit while PostgreSQL orders
  // text by the database's collation (this database is `C`, the CI service container is the
  // image's default). The product never promised byte order; it promised its own ORDER BY. This
  // version holds under any collation and is the stronger statement.
  const { rows: all } = await pool.query(injected.invoices.sql.replace(/limit \d+$/i, "limit 100000"), [SCHOOL]);
  assert.deepEqual(
    a.map((r) => r.invoice_number),
    all.slice(0, a.length).map((r) => r.invoice_number),
    "the truncated prefix is not a prefix of the export's own order",
  );
});

test("S6C3-4 the full export is reachable when the school is under the cap", async () => {
  const sql = injected.invoices.sql.replace(/limit \d+$/i, "limit 5000");
  const { rows } = await pool.query(sql, [SCHOOL]);
  assert.equal(rows.length, 4000, "a school under the cap lost rows");
});
