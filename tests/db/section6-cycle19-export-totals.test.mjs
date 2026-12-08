/**
 * Section 6, cycle 19 — the exported payment file must total to the money the
 * school actually holds (S6-28).
 *
 * The export is a CSV that a bursar opens in Excel and totals. MEASURED before
 * the fix, one 40,000 cash receipt plus one 20,000 receipt later refunded with a
 * provider reference:
 *
 *   receipt           date        amount    status
 *   RCT-2026-000001   2026-11-15  40000.00  confirmed
 *   RCT-2026-000002   2026-11-16  20000.00  reversed
 *
 *   sum of the exported amount column : 60000
 *   what invoice_balances reports paid: 40000
 *   and the school holds               : 40000
 *
 * A reversed payment shipped at its full POSITIVE value, so the file a finance
 * officer totals overstated receipts by every refund the school had ever issued.
 * `invoice_balances` was already right — nothing on screen disagreed with the
 * database, only the file did.
 *
 *  S6C19-1  the signed net column sums to the money held, not the money receipted
 *  S6C19-2  the receipt's own `amount` is unchanged: the reversal is shown, not erased
 *  S6C19-3  a refunded receipt nets to ZERO (it came in and went back out, it did not
 *           arrive negatively), while its amount and status stay visible
 *  S6C19-4  with no reversals the two totals agree (the fix changes nothing for the normal case)
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import "../storage/register.mjs";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const TAG = randomUUID().slice(0, 8);
const SCHOOL = randomUUID();
const QUIET = randomUUID();
const USER = randomUUID();
// S2-C1-02: a refund must be approved by somebody other than the person who recorded
// the payment. This fixture needs a second finance user for exactly that reason.
const APPROVER = randomUUID();
let PUPIL, QPUPIL, INVOICE, QINVOICE;

const asRole = async () => asRoleAs(USER);
const asRoleAs = async (who) => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [who]);
  await c.query("select set_config('app.money_backdate_reason','cycle 19 export totals',$1)", [true]);
  return c;
};

before(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  for (const s of [SCHOOL, QUIET]) {
    await c.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [s, `C19 ${s.slice(0, 4)}`, `c19-${s.slice(0, 8)}`]);
    await c.query("insert into public.school_settings (school_id) values ($1)", [s]);
  }
  await c.query("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [USER, `c19-${TAG}@example.invalid`]);
  await c.query("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [APPROVER, `c19-approver-${TAG}@example.invalid`]);
  const perms = (await c.query("select key from public.permissions where key like 'finance.%'")).rows.map((r) => r.key);
  for (const s of [SCHOOL, QUIET]) {
    const m = (await c.query("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [s, USER])).rows[0].id;
    const r = (await c.query("insert into public.roles (school_id,key,name) values ($1,'school_admin','Administrator') returning id", [s])).rows[0].id;
    await c.query("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])", [s, r, perms]);
    await c.query("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [s, m, r]);
    // the second signature: same permissions, a different person
    const m2 = (await c.query("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [s, APPROVER])).rows[0].id;
    await c.query("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [s, m2, r]);
  }
  await c.query("commit");
  c.release();

  for (const [s, n] of [[SCHOOL, "C19-1"], [QUIET, "C19-2"]]) {
    const st = (await pool.query("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Export','Pupil','female','2011-01-01','active',$2) returning id", [s, n])).rows[0].id;
    const y = (await pool.query("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [s])).rows[0].id;
    const inv = (await pool.query(`insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
      values ($1,$2,$3,'TZS',100000,'issued','2026-10-01','2026-10-31',$4) returning id`, [s, st, y, n])).rows[0].id;
    if (s === SCHOOL) { PUPIL = st; INVOICE = inv; } else { QPUPIL = st; QINVOICE = inv; }
  }

  const c2 = await asRole();
  await c2.query("select public.record_payment($1,$2,40000,'cash',$3,'2026-11-15','Office',$4,$5)", [SCHOOL, PUPIL, `RC-${TAG}-a`, `k-${TAG}-a`, INVOICE]);
  const rev = (await c2.query("select public.record_payment($1,$2,20000,'cash',$3,'2026-11-16','Office',$4,$5) p",
    [SCHOOL, PUPIL, `RC-${TAG}-b`, `k-${TAG}-b`, INVOICE])).rows[0].p;
  // the quiet school: one plain receipt, never reversed
  await c2.query("select public.record_payment($1,$2,30000,'cash',$3,'2026-11-15','Office',$4,$5)", [QUIET, QPUPIL, `RC-${TAG}-q`, `k-${TAG}-q`, QINVOICE]);
  await c2.query("commit");
  c2.release();
  // S2-C1-02: the recorder above cannot approve their own refund, so a second finance
  // user does it -- which is the two-signature flow the rule is meant to force.
  const c3 = await asRoleAs(APPROVER);
  await c3.query("select public.reverse_payment($1,$2,$3,$4,$5)", [SCHOOL, rev, "refund", "cycle 19 export totals", "MPESA-REV-C19"]);
  await c3.query("commit");
  c3.release();
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  for (const s of [SCHOOL, QUIET]) await sweepSchool(c, s);
  await c.query("delete from auth.users where id = $1", [USER]).catch(() => {});
  await c.query("commit");
  c.release();
  await pool.end();
});

// The export's own SQL, run exactly as the route runs it. Kept in step with
// src/dal/reports.ts by reading the signed expression the route ships.
const exportRows = async (school) => {
  const { EXPORTS } = await import("../../src/dal/reports.ts");
  const def = EXPORTS.payments;
  return (await pool.query(def.sql, [school])).rows;
};

test("S6C19-1 the signed net column totals the money the school holds", async () => {
  const rs = await exportRows(SCHOOL);
  assert.equal(rs.length, 2, "both receipts are exported — a reversed receipt is not deleted");
  const net = rs.reduce((a, r) => a + Number(r.amount_net), 0);
  const confirmed = rs.filter((r) => r.status === "confirmed").reduce((a, r) => a + Number(r.amount), 0);
  assert.equal(net, 40000, `the file must total what is held (40,000), not what was receipted (60,000); got ${net}`);
  assert.equal(net, confirmed, "and it must agree with the confirmed receipts");
  const balances = (await pool.query("select paid_amount::text p from public.invoice_balances where invoice_id = $1", [INVOICE])).rows[0];
  assert.equal(Number(balances.p), net, "the export and invoice_balances must not disagree about the same money");
});

test("S6C19-2 the receipt's own amount is still the receipt's amount", async () => {
  const rs = await exportRows(SCHOOL);
  const reversed = rs.find((r) => r.status === "reversed");
  assert.equal(Number(reversed.amount), 20000,
    "the reversal is shown, not rewritten: the clerk's original receipt value is preserved");
});

test("S6C19-3 a refunded receipt nets to zero, and is still visible", async () => {
  const rs = await exportRows(SCHOOL);
  const reversed = rs.find((r) => r.status === "reversed");
  assert.equal(Number(reversed.amount_net), 0,
    "refunded money is not held: it came in and went back out, so it must not count as a negative arrival");
  assert.equal(reversed.status, "reversed", "and the row still says why it nets to nothing");
  const confirmed = rs.find((r) => r.status === "confirmed");
  assert.equal(Number(confirmed.amount_net), 40000, "a confirmed receipt is positive");
});

test("S6C19-4 with no reversal the two columns agree", async () => {
  const rs = await exportRows(QUIET);
  assert.equal(rs.length, 1);
  assert.equal(Number(rs[0].amount), 30000);
  assert.equal(Number(rs[0].amount_net), 30000, "the fix must not disturb an ordinary export");
});
