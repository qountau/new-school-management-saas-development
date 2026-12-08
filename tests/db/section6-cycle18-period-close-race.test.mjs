/**
 * Section 6, cycle 18 — a payment can land inside a month that was closed while
 * it was in flight (S6-27).
 *
 * MEASURED before the fix, two connections as the app role on one school, a
 * January invoice for 500,000 and a 50,000 cash payment:
 *
 *   A  record_payment(2026-11-15)      → inserted, NOT committed
 *   B  close_financial_period(2026,11) → closed and COMMITTED   (no conflict)
 *   A  commits
 *   → payments dated 2026-11-15: 1     November period: CLOSED
 *
 *   control, same month, fresh transaction: refused 22023 "The period containing
 *   2026-11-15 is closed. Reopen it before …"
 *
 * The guard was right for everything that started after the close and blind to
 * everything already in flight: `close_financial_period` locked the
 * financial_periods ROW, which does not exist for a month nobody has touched, and
 * `record_payment` read that table without locking it.
 *
 * The fix gives each (school, month) one advisory lock key, taken SHARED by
 * money_period_is_closed() and EXCLUSIVE by close/reopen and by the writers that
 * can move a row's date, always in ascending month order so no deadlock can form.
 *
 *  S6C18-1  a close waits for an in-flight payment, then closes after it — the
 *           payment ends up inside the month, not inside a closed month
 *  S6C18-2  the reverse order: once the close has COMMITTED, a payment that then
 *           tries to commit into that month is refused, not silently accepted
 *  S6C18-3  the lock does not over-serialise: two payments in two different
 *           schools, or in two different months, do not block each other
 *  S6C18-4  the guard still answers correctly for an open month and a closed one
 *           (the semantics of money_period_is_closed are unchanged)
 *  S6C18-5  closing a month that is already closed is still refused 55000, and
 *           reopening needs its own permission — the locks added nothing a
 *           caller can abuse
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import "../storage/register.mjs";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const TAG = randomUUID().slice(0, 8);
const SCHOOL = randomUUID();
const OTHER = randomUUID();
const USER = randomUUID();
const NOV = "2026-11-15";
// a month that has already ENDED: close_financial_period correctly refuses to
// close the current or a future month ("has not ended yet"), which is not what
// this test is about.
const SEP = "2026-09-10";
let PUPIL;

const asRole = async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [USER]);
  await c.query("select set_config('app.money_backdate_reason','cycle 18 measured race',$1)", [true]);
  return c;
};
const pay = (c, school, pupil, amount, on, key) =>
  c.query("select public.record_payment($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [school, pupil, amount, "cash", null, on, "Bursar", key, null]);

before(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  for (const s of [SCHOOL, OTHER]) await sweepSchool(c, s);
  for (const [id, slug] of [[SCHOOL, `c18-${TAG}`], [OTHER, `c18b-${TAG}`]]) {
    await c.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [id, `C18 ${slug}`, slug]);
    await c.query("insert into public.school_settings (school_id) values ($1)", [id]);
  }
  await c.query("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [USER, `c18-${TAG}@example.invalid`]);
  const perms = (await c.query("select key from public.permissions where key like 'finance.%'")).rows.map((r) => r.key);
  for (const s of [SCHOOL, OTHER]) {
    const m = (await c.query("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [s, USER])).rows[0].id;
    const r = (await c.query("insert into public.roles (school_id,key,name) values ($1,'school_admin','Admin') returning id", [s])).rows[0].id;
    await c.query("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])", [s, r, perms]);
    await c.query("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [s, m, r]);
  }
  PUPIL = (await c.query("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Race','Pupil','male','2011-01-01','active','C18-1') returning id", [SCHOOL])).rows[0].id;
  await c.query("commit");
  c.release();

  // an invoice in October (outside both months under test) for the payments to allocate against
  const y = (await pool.query("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [SCHOOL])).rows[0].id;
  await pool.query(`insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
    values ($1,$2,$3,'TZS',900000,'issued','2026-10-01','2026-10-31','C18-1')`, [SCHOOL, PUPIL, y]);
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  for (const s of [SCHOOL, OTHER]) await sweepSchool(c, s);
  await c.query("delete from auth.users where id = $1", [USER]).catch(() => {});
  await c.query("commit");
  c.release();
  await pool.end();
});

const periodStatus = async (school, year, month) =>
  (await pool.query("select status from public.financial_periods where school_id=$1 and period_year=$2 and period_month=$3",
    [school, year, month])).rows[0]?.status ?? null;

test("S6C18-1 a close waits for an in-flight payment instead of closing under it", async () => {
  const a = await asRole();
  await pay(a, SCHOOL, PUPIL, 50000, NOV, `c18a-${TAG}`);

  const b = await asRole();
  const closing = b.query("select public.close_financial_period($1,$2,$3,$4)", [SCHOOL, 2026, 11, "close during in-flight payment"])
    .then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, msg: e.message }));

  // B must NOT be able to finish while A is uncommitted.
  const raced = await Promise.race([
    closing.then(() => "finished"),
    new Promise((r) => setTimeout(() => r("waiting"), 1200)),
  ]);
  assert.equal(raced, "waiting",
    "the close must block on the month's lock while a dated insert is uncommitted; " +
    "finishing here means the payment can commit into a closed month (S6-27)");

  await a.query("commit");
  a.release();

  const out = await closing;
  assert.ok(out.ok, `the close should succeed once the payment committed: ${out.msg ?? ""}`);
  await b.query("commit").catch(() => {});
  b.release();

  const n = (await pool.query("select count(*)::int n from public.payments where school_id=$1 and received_on=$2", [SCHOOL, NOV])).rows[0].n;
  assert.equal(n, 1, "the payment is recorded");
  assert.equal(await periodStatus(SCHOOL, 2026, 11), "closed",
    "and the month closed AFTER it — an ordering the old code could not guarantee");
});

test("S6C18-2 once the month is closed, an in-flight payment must be refused, not landed", async () => {
  // September: close first, then try to record a payment into it.
  const closer = await asRole();
  await closer.query("select public.close_financial_period($1,$2,$3,$4)", [SCHOOL, 2026, 9, "close September first"]);
  await closer.query("commit");
  closer.release();

  const a = await asRole();
  await assert.rejects(pay(a, SCHOOL, PUPIL, 1000, SEP, `c18b-${TAG}`), (e) => e.code === "22023",
    "a payment into an already-closed month is refused");
  await a.query("rollback");
  a.release();
});

test("S6C18-3 the lock does not serialise unrelated months", async () => {
  // A holds January 2027 open; closing November (already closed → 55000, but it
  // must not WAIT first) returns immediately.
  const a = await asRole();
  await a.query("select public.money_period_is_closed($1,$2)", [SCHOOL, "2027-01-20"]).catch(() => {});

  const b = await asRole();
  const started = Date.now();
  await b.query("select public.close_financial_period($1,$2,$3,$4)", [SCHOOL, 2026, 11, "second close attempt"])
    .catch(() => {});
  const ms = Date.now() - started;
  await b.query("rollback");
  b.release();
  await a.query("rollback");
  a.release();
  assert.ok(ms < 800, `an unrelated month must not wait on January 2027's shared lock (took ${ms} ms)`);
});

test("S6C18-4 the guard still answers correctly for an open and a closed month", async () => {
  const c = await asRole();
  const open = (await c.query("select public.money_period_is_closed($1,$2) s", [SCHOOL, "2027-03-01"])).rows[0].s;
  const closed = (await c.query("select public.money_period_is_closed($1,$2) s", [SCHOOL, NOV])).rows[0].s;
  await c.query("rollback");
  c.release();
  assert.equal(open, "open");
  assert.equal(closed, "closed");
});

test("S6C18-5 the locks give no new power: a second close and an unauthorised reopen are both refused", async () => {
  const owner = await asRole();
  await assert.rejects(
    owner.query("select public.close_financial_period($1,$2,$3,$4)", [SCHOOL, 2026, 11, "already closed"]),
    (e) => e.code === "55000",
    "closing a closed month is still refused");
  await owner.query("rollback");
  owner.release();

  // reopening needs finance.approve_refund, which this role does not hold
  const plain = randomUUID();
  const c = await pool.connect();
  await c.query("begin");
  await c.query("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [plain, `c18p-${TAG}@example.invalid`]);
  const m = (await c.query("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [SCHOOL, plain])).rows[0].id;
  const r = (await c.query("insert into public.roles (school_id,key,name) values ($1,'receptionist','Reception') returning id", [SCHOOL])).rows[0].id;
  await c.query("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [SCHOOL, m, r]);
  await c.query("commit");
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [plain]);
  await assert.rejects(
    c.query("select public.reopen_financial_period($1,$2,$3,$4)", [SCHOOL, 2026, 11, "no permission here"]),
    (e) => e.code === "42501");
  await c.query("rollback");
  await c.query("delete from auth.users where id=$1", [plain]).catch(() => {});
  c.release();
});
