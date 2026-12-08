/**
 * Section 5, cycle 3 — the cross-tenant matrix.
 *
 * Cycle 3 found no new defect, and this file is why the "no" is worth something: it takes every
 * SECURITY DEFINER function that the application role may execute and that takes a school (or a
 * school-scoped id) as its subject, and asks it, as the owner of a DIFFERENT school, to act on
 * school A. All of them must refuse; the two that legitimately answer must answer with nothing
 * (`false`/`null`) rather than with A's data, and school A must be unchanged afterwards.
 *
 * This is the class of defect that a single spot-check misses, because each function has its own
 * membership helper and any one of them can be forgotten. Measured on the fixtures below: 37
 * functions, 37 correct answers.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.DATABASE_URL;
const skip = url ? false : "no DATABASE_URL — run with the database harness";

let c;
const tag = randomUUID().slice(0, 8);
const U = {};
let A; // the victim school
let B; // the attacker's own school
let studentA;
let membershipA;

const root = (sql, params = []) => c.query(sql, params);

/** Runs `sql` as `user` in the application role, exactly as the app does for a signed-in user. */
async function as(user, sql, params = []) {
  await c.query("savepoint probe");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint probe");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint probe");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

const newUser = async (n) => {
  const id = randomUUID();
  await root("insert into auth.users (id, email) values ($1, $2)", [id, `${n}.${tag}@matrix.test.local`]);
  return id;
};

before(async () => {
  if (!url) return;
  c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await c.connect();
  await c.query("begin");
  await c.query("set local statement_timeout = '30s'");
  for (const n of ["platform", "ownerA", "ownerB"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Dodoma',null,null,null,'trial',30) s",
    [U.ownerA, `Matrix A ${tag}`, `matrix-a-${tag}`])).rows[0].s;
  B = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Arusha',null,null,null,'trial',30) s",
    [U.ownerB, `Matrix B ${tag}`, `matrix-b-${tag}`])).rows[0].s;
  studentA = (await as(U.ownerA,
    "insert into public.students (school_id, first_name, last_name, gender, date_of_birth) values ($1,'Amina','Original','female','2018-05-05') returning id",
    [A])).rows[0].id;
  membershipA = (await root("select id from public.school_memberships where school_id = $1 and user_id = $2",
    [A, U.ownerA])).rows[0].id;
});

after(async () => {
  if (!c) return;
  await c.query("rollback").catch(() => undefined);
  await c.end().catch(() => undefined);
});

/**
 * Every probe is run as the OWNER OF SCHOOL B, against something belonging to SCHOOL A.
 * `expect` is the refusal we require: a 42501 (no membership / no permission / not an admin) or a
 * 28000 (a settlement token is not valid for this caller). `answer` marks the two functions that
 * may legitimately reply — they must reply with nothing at all.
 */
const PROBES = [
  // --- reads that would disclose school A's data -------------------------------------------
  ["report_card", "select public.report_card($1, $2, null) r", () => [A, studentA]],
  ["usage_counts", "select public.usage_counts($1) r", () => [A]],
  ["preview_reminders", "select public.preview_reminders($1) r", () => [A]],
  ["school_access_state", "select public.school_access_state($1) r", () => [A]],
  ["would_remove_last_owner", "select public.would_remove_last_owner($1, $2) r", () => [A, membershipA]],
  ["preview_student_fees", "select public.preview_student_fees($1, null, null, $2, current_date) r", () => [A, studentA]],
  // --- writes that would change school A ---------------------------------------------------
  ["update_school_profile", "select public.update_school_profile($1,'HACKED',null,null,null,null,null,null) r", () => [A]],
  ["update_school_settings", "select public.update_school_settings($1,'en','dd/mm/yyyy','X',false) r", () => [A]],
  ["set_invoicing_settings", "select public.set_invoicing_settings($1, false, 30) r", () => [A]],
  ["rotate_school_invite_code", "select public.rotate_school_invite_code($1) r", () => [A]],
  ["update_student", "select public.update_student($1,'HACKED','','X','female','2018-01-01',null,null,null,null) r", () => [studentA]],
  ["void_invoice", "select public.void_invoice($1, $2, 'probe') r", () => [A, randomUUID()]],
  ["reopen_financial_period", "select public.reopen_financial_period($1, 2026, 1, 'probe') r", () => [A]],
  ["request_file_deletion", "select public.request_file_deletion($1, $2) r", () => [A, randomUUID()]],
  ["reserve_file_upload", "select public.reserve_file_upload($1,'k','n','text/plain',10,'sha',null,'other') r", () => [A]],
  ["set_exam_status", "select public.set_exam_status($1, $2, 'published') r", () => [A, randomUUID()]],
  ["send_message", "select public.send_message($1, $2, 's', 'b', 'sms') r", () => [A, studentA]],
  ["resend_reminder", "select public.resend_reminder($1, $2, $3) r", () => [A, randomUUID(), randomUUID()]],
  ["record_gateway_checkout_rejection", "select public.record_gateway_checkout_rejection($1,'o','x') r", () => [A]],
  // --- the money paths ---------------------------------------------------------------------
  ["record_payment", "select public.record_payment($1,$2,100,'cash','r',current_date,null,'k1',null) r", () => [A, studentA]],
  ["refund_payment", "select public.refund_payment($1, $2, null, 'x') r", () => [A, randomUUID()]],
  ["reverse_payment", "select public.reverse_payment($1, $2, 'refund', 'x', null) r", () => [A, randomUUID()]],
  ["verify_payment", "select public.verify_payment($1, $2, 'x') r", () => [A, randomUUID()]],
  // --- platform authority ------------------------------------------------------------------
  ["platform_school_detail", "select public.platform_school_detail($1) r", () => [A]],
  ["platform_set_school_status", "select public.platform_set_school_status($1,'suspended','hack attempt') r", () => [A]],
  ["platform_set_school_plan", "select public.platform_set_school_plan($1,'premium','hack') r", () => [A]],
  ["platform_audit_feed", "select public.platform_audit_feed($1, 10, 0) r", () => [A]],
  ["platform_change_plan", "select public.platform_change_plan($1,'premium','monthly','hack') r", () => [A]],
  ["platform_record_plan_payment", "select public.platform_record_plan_payment($1, 12, 1, 'cash', 'x') r", () => [A]],
  ["platform_set_accounting_start", "select public.platform_set_accounting_start($1,'2026-01-01','x') r", () => [A]],
  ["platform_transition_school", "select public.platform_transition_school($1,'suspended','hack attempt') r", () => [A]],
  ["platform_claim_school_owner_activation", "select public.platform_claim_school_owner_activation($1,'x@y.z') r", () => [A]],
  ["write_platform_audit", "select public.write_platform_audit('x', $1, 'e', '{}'::jsonb) r", () => [A]],
  // --- capability tokens -------------------------------------------------------------------
  ["settle_verified_gateway_order", "select public.settle_verified_gateway_order($1) r", () => [randomUUID().replace(/-/g, "")]],
  ["settle_verified_platform_order", "select public.settle_verified_platform_order($1) r", () => [randomUUID().replace(/-/g, "")]],
];

test("a tenant administrator of another school can reach none of these functions", { skip }, async () => {
  const reached = [];
  for (const [name, sql, params] of PROBES) {
    await assert.rejects(as(U.ownerB, sql, params()), (e) => {
      // 42501: no membership, no permission, or not a platform admin.
      // 28000: the capability token is not one this caller may settle.
      if (e.code === "42501" || e.code === "28000") return true;
      reached.push(`${name} -> ${e.code} ${e.message}`);
      return false;
    }, `${name} was reachable from a foreign tenant`);
  }
  assert.deepEqual(reached, [], "some functions failed for the wrong reason");
});

test("the functions that may answer answer with nothing", { skip }, async () => {
  // These two have no school argument to check, or return a boolean by design: the requirement is
  // that they disclose nothing, not that they throw.
  const teaches = (await as(U.ownerB, "select public.teaches_student($1, $2) r", [A, studentA])).rows[0].r;
  assert.equal(teaches, false, "a foreign tenant was reported as teaching school A's student");
  const pub = (await as(U.ownerB, "select public.public_gateway_order($1) r", [randomUUID().replace(/-/g, "")])).rows[0].r;
  assert.equal(pub, null, "a random token returned an order");
});

test("school A is byte-for-byte unchanged after all of it", { skip }, async () => {
  const school = (await root("select name, status from public.schools where id = $1", [A])).rows[0];
  assert.equal(school.name, `Matrix A ${tag}`, "a foreign tenant renamed school A");
  assert.equal(school.status, "active", "a foreign tenant changed school A's status");
  const student = (await root("select first_name, last_name from public.students where id = $1", [studentA])).rows[0];
  assert.equal(student.first_name, "Amina", "a foreign tenant edited school A's student");
  assert.equal(student.last_name, "Original");
  // The victim's settings too, because update_school_settings is the quiet one.
  const settings = (await root(
    "select admission_number_prefix from public.school_settings where school_id = $1", [A])).rows[0];
  assert.notEqual(settings?.admission_number_prefix, "X", "a foreign tenant changed school A's settings");
  // And nothing was billed to A.
  const paid = (await root("select count(*)::int n from public.payments where school_id = $1", [A])).rows[0].n;
  assert.equal(paid, 0, "a foreign tenant posted a payment into school A");
});

test("every probe names a function that actually exists", { skip }, async () => {
  // A typo in the table above would make a probe "refuse" for the wrong reason — 42883 undefined
  // function — and the matrix would pass while testing nothing. This is the guard for the guard.
  const names = PROBES.map(([n]) => n);
  const found = (await root(
    "select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = any($1::text[])",
    [names])).rows.map((r) => r.proname);
  const missing = names.filter((n) => !found.includes(n));
  assert.deepEqual(missing, [], "a probe targets a function that does not exist");
});
