/**
 * Section 2 deep audit, cycle 2 — writing money off the books costs the same
 * permission as sending it back (S2-C2-02).
 *
 * settle_verified_gateway_order parks a surplus it cannot apply in
 * unmatched_payments and hands it to a human. Two of the three ways out of that
 * queue were gated: `refund_required` needs finance.approve_refund at
 * complete_unmatched_refund, and `applied` needs a real confirmed payment that
 * matches the provider's evidence. `dismissed` needed only finance.record_payment.
 *
 * MEASURED before the fix, as the accountant actor, on a provider-confirmed 5,000
 * surplus:
 *   resolve_unmatched_payment(u, 'dismissed', 'wrote it off at the desk')
 *   -> {"status":"dismissed"}
 * and then, as the headmaster:
 *   resolve_unmatched_payment(u, 'refund_required', 'return it to the parent')
 *   -> 55000 Already resolved
 *
 * One button held by the desk that takes the cash erased money that arrived through
 * the gateway, permanently for that row.
 *
 *  S2C2D-1  a bursar cannot dismiss a provider-confirmed surplus (42501)
 *  S2C2D-2  the headmaster can, and the row really moves to dismissed
 *  S2C2D-3  `applied` still refuses without a matching confirmed payment
 *  S2C2D-4  a dismissed row is terminal: even the headmaster cannot then refund it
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
const BURSAR = randomUUID();
const HEAD = randomUUID();
const BURSAR_PERMS = ["students.view", "finance.view", "finance.manage_fees", "finance.record_payment", "finance.manage_expenses", "reports.view"];
const HEAD_PERMS = ["students.view", "finance.view", "finance.manage_fees", "finance.record_payment", "finance.approve_refund", "reports.view"];
let STUDENT, YEAR, INVOICE;
let seq = 0;

const asUser = async (U) => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [U]);
  return c;
};
// park a provider-confirmed surplus exactly as the over-payment path does
const park = () => pool.query(
  `insert into public.unmatched_payments (school_id, domain, order_id, invoice_id, amount, currency, reason,
     order_status_at_receipt, evidence_status, provider_amount, provider_currency, evidence_confirmed_at, status)
   values ($1,'school_fee',$2,$3,5000,'TZS','over_payment','paid','provider_confirmed',5000,'TZS',now(),'pending_review')
   returning id`, [SCHOOL, `pay-c2-${TAG}-${++seq}`, INVOICE]).then((r) => r.rows[0].id);

before(async () => {
  const c = await pool.connect();
  await c.query("begin"); await c.query("set local session_replication_role = replica");
  await c.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [SCHOOL, `S2C2 ${TAG}`, `s2c2-${TAG}`]);
  await c.query("insert into public.school_settings (school_id) values ($1)", [SCHOOL]);
  for (const [U, perms] of [[BURSAR, BURSAR_PERMS], [HEAD, HEAD_PERMS]]) {
    await c.query("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [U, `s2c2-${U.slice(0, 8)}@example.invalid`]);
    const m = (await c.query("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [SCHOOL, U])).rows[0].id;
    const r = (await c.query("insert into public.roles (school_id,key,name) values ($1,$2,'Role') returning id", [SCHOOL, `r_${U.slice(0, 8)}`])).rows[0].id;
    await c.query("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])", [SCHOOL, r, perms]);
    await c.query("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [SCHOOL, m, r]);
  }
  await c.query("commit"); c.release();
  STUDENT = (await pool.query("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Hold','Pupil','male','2011-01-01','active','S2C2-1') returning id", [SCHOOL])).rows[0].id;
  YEAR = (await pool.query("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [SCHOOL])).rows[0].id;
  INVOICE = (await pool.query(`insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
    values ($1,$2,$3,'TZS',50000,'issued','2026-10-01','2026-10-31','S2C2-1') returning id`, [SCHOOL, STUDENT, YEAR])).rows[0].id;
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin"); await c.query("set local session_replication_role = replica");
  await sweepSchool(c, SCHOOL);
  for (const u of [BURSAR, HEAD]) await c.query("delete from auth.users where id = $1", [u]).catch(() => {});
  await c.query("commit"); c.release();
  await pool.end();
});

test("S2C2D-1 a bursar cannot dismiss a provider-confirmed surplus", async () => {
  const u = await park();
  const c = await asUser(BURSAR);
  await assert.rejects(
    c.query("select public.resolve_unmatched_payment($1,'dismissed','wrote it off at the desk')", [u]),
    (e) => e.code === "42501" && /approve_refund/.test(e.message),
    "dismissing writes real money off the books; finance.record_payment alone must not be enough (S2-C2-02)");
  await c.query("rollback"); c.release();
  const st = (await pool.query("select status from public.unmatched_payments where id = $1", [u])).rows[0].status;
  assert.equal(st, "pending_review", "and the row is untouched, still waiting for someone who can decide");
});

test("S2C2D-2 the headmaster can dismiss, and the row moves", async () => {
  const u = await park();
  const c = await asUser(HEAD);
  await c.query("select public.resolve_unmatched_payment($1,'dismissed','written off, approved by the head')", [u]);
  await c.query("commit"); c.release();
  const st = (await pool.query("select status from public.unmatched_payments where id = $1", [u])).rows[0].status;
  assert.equal(st, "dismissed", "the permitted path still works");
});

test("S2C2D-3 `applied` still refuses without a matching confirmed payment", async () => {
  const u = await park();
  const c = await asUser(BURSAR);
  await assert.rejects(
    c.query("select public.resolve_unmatched_payment($1,'applied','apply it to the invoice')", [u]),
    (e) => e.code === "22023" && /confirmed payment/.test(e.message),
    "the guard that existed before this change must not have been loosened");
  await c.query("rollback"); c.release();
});

test("S2C2D-4 a dismissed row is terminal — even the headmaster cannot then refund it", async () => {
  const u = await park();
  const c = await asUser(HEAD);
  await c.query("select public.resolve_unmatched_payment($1,'dismissed','written off, approved by the head')", [u]);
  await c.query("commit"); c.release();
  const c2 = await asUser(HEAD);
  await assert.rejects(
    c2.query("select public.resolve_unmatched_payment($1,'refund_required','actually, return it')", [u]),
    (e) => e.code === "55000",
    "this is exactly why the permission had to move: the dismissal cannot be undone");
  await c2.query("rollback"); c2.release();
});
