/**
 * Section 6, cycle 11 — the student list at the plan ceiling (S6-16).
 *
 * MEASURED DEFECT. A `growth`-plan school (2,000 pupils, the plan's ceiling in
 * subscription_plans) took 7,624 ms to count the student list, 3,504 ms for page
 * one and 6,687 ms for a deep page — as the app role `authenticated`, so row
 * level security applied. With RLS not applying the same queries were 18.4 /
 * 1.0 / 49.4 ms, so the policy was the whole cost: `may_view_student` was a
 * chain of four SECURITY DEFINER subqueries invoked once per candidate row
 * (3.79 ms per row, measured).
 *
 * The fix states the rule once, with no row-derived argument, so the planner
 * evaluates it once per statement (hashed subplan, loops=1):
 *
 *   correlated per-row function      2,604 ms
 *   (school_id, id) in pairs()           4 ms
 *
 * These tests are the correctness half. A faster policy that shows one child to
 * the wrong person, or hides a class from the teacher who taught it, is not a
 * fix. So:
 *
 *  S6C11-1  a school admin holding students.view sees every pupil (unchanged)
 *  S6C11-2  a teacher sees only the pupils of the classes they are assigned to
 *  S6C11-3  a teacher keeps the class list they taught, after the pupils moved on
 *  S6C11-4  a guardian sees their own children and nobody else's
 *  S6C11-5  a non-teaching leadership role keeps the school-wide view even when
 *           it also holds `teacher` (the is_teaching_only carve-out)
 *  S6C11-6  someone with no students.view, and not a teacher or guardian, sees
 *           nothing — the escalation guard
 *  S6C11-7  a member of another school sees none of this school's pupils
 *  S6C11-8  the list query no longer pays per row: a page of a 2,000-pupil
 *           school stays under a generous wall-clock bound
 *
 * S6C11-5 and S6C11-6 exist because the first draft of the fix had a separate
 * boolean "sees everything" fast path whose `and`/`or` precedence would have
 * handed every pupil to any leadership-role holder. The fix now has one rule;
 * these two tests are what would have caught that draft.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });
const SCHOOL = "00000000-0000-4000-8000-000000d11001";
const OTHER_SCHOOL = "00000000-0000-4000-8000-000000d11002";
const ADMIN = "00000000-0000-4000-8000-000000d11010";
const TEACHER = "00000000-0000-4000-8000-000000d11011";
const GUARDIAN = "00000000-0000-4000-8000-000000d11012";
const OUTSIDER = "00000000-0000-4000-8000-000000d11013";
const STRANGER = "00000000-0000-4000-8000-000000d11014";
const LEADER_TEACHER = "00000000-0000-4000-8000-000000d11015";
const OTHER_ADMIN = "00000000-0000-4000-8000-000000d11016";

let YEAR, FORM_A, FORM_B, OLD_YEAR, OLD_CLASS;
let ALICE, BOB, CAROL, DAVE, ERIN, OLD_PUPIL;

const CLEAN = [
  "delete from public.teacher_assignments where school_id = $1",
  "delete from public.student_guardians where school_id = $1",
  "delete from public.guardians where school_id = $1",
  "delete from public.student_enrollments where school_id = $1",
  "delete from public.students where school_id = $1",
  "delete from public.classes where school_id = $1",
  "delete from public.academic_years where school_id = $1",
  "delete from public.membership_roles where school_id = $1",
  "delete from public.school_memberships where school_id = $1",
  "delete from public.role_permissions where school_id = $1",
  "delete from public.roles where school_id = $1",
  "delete from public.school_settings where school_id = $1",
  "delete from public.audit_logs where school_id = $1",
  // cycle 17: the capacity counter is NOT derived from the pupil rows — it is a
  // running total that _adjust_capacity() moves on every pupil insert and delete.
  // The pupils above are deleted here, which decrements it, but this fixture
  // creates the school fresh each run, so what accumulated across runs was never
  // returned to zero: the fixed SCHOOL id carried active_students = 150 (the
  // `trial` plan's max_students) and every later run died in before() with
  // 'Plan capacity limit reached' — 9 tests red in cycle 17 for a reason that has
  // nothing to do with what they test. Clearing it makes each run start from 0.
  // (Measured: the counter survived with no school row at all, because
  // _adjust_capacity's negative branch is an UPDATE that simply matches nothing.)
  "delete from public.school_plan_usage where school_id = $1",
  "delete from public.school_subscriptions where school_id = $1",
  "delete from public.schools where id = $1",
];

/** Run `fn` as `userId`, in a transaction that is always rolled back. */
async function asUser(userId, fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await c.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
    const out = await fn(c);
    await c.query("rollback");
    return out;
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}

/** The ids of the students this caller can actually read. */
const visible = (c) =>
  c.query(`select id from public.students where school_id = $1 order by admission_number`, [SCHOOL])
    .then((r) => r.rows.map((x) => x.id));

async function makeUser(id, email) {
  await pool.query(`insert into auth.users (id,email) values ($1,$2) on conflict do nothing`, [id, email]);
  return (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [SCHOOL, id])).rows[0].id;
}

before(async () => {
  // cycle 17 (S6-25): the enumerated sweep covers every table with a school_id,
  // including the capacity counter that a hand-written list forgot.
  const c0 = await pool.connect();
  await c0.query("begin");
  await c0.query("set local session_replication_role = replica");
  await sweepSchool(c0, SCHOOL);
  await sweepSchool(c0, OTHER_SCHOOL);
  await c0.query("commit");
  c0.release();

  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of CLEAN) await pool.query(q, [SCHOOL]);
  for (const q of CLEAN) await pool.query(q, [OTHER_SCHOOL]);
  await pool.query("commit");

  await pool.query("begin");

  for (const [id, name, slug] of [[SCHOOL, "Cycle 11 School", "s6-c11"], [OTHER_SCHOOL, "Cycle 11 Other", "s6-c11b"]]) {
    await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')`, [id, name, slug]);
    await pool.query(`insert into public.school_settings (school_id) values ($1)`, [id]);
  }

  // Roles. `students.view` is what the school-wide branches key on; `teacher` is
  // the key is_teaching_only looks for; the leadership key is what the carve-out
  // checks.
  const mkRole = async (school, key, perms) => {
    const id = (await pool.query(
      `insert into public.roles (school_id,key,name) values ($1,$2,$2) returning id`, [school, key])).rows[0].id;
    if (perms.length) {
      await pool.query(
        `insert into public.role_permissions (school_id,role_id,permission_id)
         select $1,$2,p.id from public.permissions p where p.key = any($3::text[])`,
        [school, id, perms]);
    }
    return id;
  };
  const adminRole = await mkRole(SCHOOL, "school_admin", ["students.view", "guardians.manage"]);
  const teacherRole = await mkRole(SCHOOL, "teacher", ["students.view"]);
  // a front-office role with no students.view at all
  const bursarRole = await mkRole(SCHOOL, "accountant", ["finance.view"]);
  const otherAdminRole = await mkRole(OTHER_SCHOOL, "school_admin", ["students.view"]);

  const adminMem = await makeUser(ADMIN, "c11-admin@example.invalid");
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, adminMem, adminRole]);

  const teacherMem = await makeUser(TEACHER, "c11-teacher@example.invalid");
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, teacherMem, teacherRole]);

  // a headmaster who ALSO teaches: not teaching-only, so keeps the school-wide view
  const headRole = await mkRole(SCHOOL, "headmaster", ["students.view"]);
  const leaderMem = await makeUser(LEADER_TEACHER, "c11-leader@example.invalid");
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3),($1,$2,$4)`,
    [SCHOOL, leaderMem, headRole, teacherRole]);

  // membership with a role that holds no students.view
  const outsiderMem = await makeUser(OUTSIDER, "c11-outsider@example.invalid");
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, outsiderMem, bursarRole]);

  // a user who is not a member of this school at all
  await pool.query(`insert into auth.users (id,email) values ($1,'c11-stranger@example.invalid') on conflict do nothing`, [STRANGER]);
  await pool.query(`insert into auth.users (id,email) values ($1,'c11-otheradmin@example.invalid') on conflict do nothing`, [OTHER_ADMIN]);
  const otherMem = (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [OTHER_SCHOOL, OTHER_ADMIN])).rows[0].id;
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [OTHER_SCHOOL, otherMem, otherAdminRole]);

  // a guardian login — a guardian is a school member too: the old rule gated
  // is_guardian_of on is_school_member, and the new rule keeps that gate.
  await pool.query(`insert into auth.users (id,email) values ($1,'c11-guardian@example.invalid') on conflict do nothing`, [GUARDIAN]);
  const guardianMem = (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`, [SCHOOL, GUARDIAN])).rows[0].id;
  const guardianRole = await mkRole(SCHOOL, "guardian", []);
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, guardianMem, guardianRole]);

  // Classes and years. Two years, so "the class I taught last year" is a real case.
  OLD_YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2025','2025-01-01','2025-12-31',false) returning id`, [SCHOOL])).rows[0].id;
  YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [SCHOOL])).rows[0].id;
  FORM_A = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form A','secondary',1) returning id`, [SCHOOL])).rows[0].id;
  FORM_B = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form B','secondary',2) returning id`, [SCHOOL])).rows[0].id;
  OLD_CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form Old','secondary',3) returning id`, [SCHOOL])).rows[0].id;

  const mkStudent = async (first, no) => (await pool.query(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,$2,'Pupil','female','2011-01-01','active',$3) returning id`, [SCHOOL, first, no])).rows[0].id;
  ALICE = await mkStudent("Alice", "C11-1");
  BOB = await mkStudent("Bob", "C11-2");
  CAROL = await mkStudent("Carol", "C11-3");
  DAVE = await mkStudent("Dave", "C11-4");
  ERIN = await mkStudent("Erin", "C11-5");
  OLD_PUPIL = await mkStudent("Old", "C11-6");

  // Alice and Bob in Form A this year; Carol in Form B; Dave in Form B but left;
  // Erin has no enrolment at all; OLD_PUPIL was in Form Old last year.
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
    values ($1,$2,$3,$4,current_date - 30,'enrolled'), ($1,$5,$3,$4,current_date - 30,'enrolled')`,
    [SCHOOL, ALICE, YEAR, FORM_A, BOB]);
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
    values ($1,$2,$3,$4,current_date - 30,'enrolled')`, [SCHOOL, CAROL, YEAR, FORM_B]);
  // Dave was enrolled and then left: a teacher of Form B still taught him.
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,ended_on,status)
    values ($1,$2,$3,$4,current_date - 90,current_date - 10,'left')`, [SCHOOL, DAVE, YEAR, FORM_B]);
  // OLD_PUPIL was in Form Old in 2025 and has no placement this year.
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,ended_on,status)
    values ($1,$2,$3,$4,'2025-01-10','2025-12-01','completed')`, [SCHOOL, OLD_PUPIL, OLD_YEAR, OLD_CLASS]);

  // The teacher is assigned Form A this year and Form Old last year.
  await pool.query(`insert into public.teacher_assignments (school_id,membership_id,class_id,academic_year_id)
    values ($1,$2,$3,$4), ($1,$2,$5,$6)`, [SCHOOL, teacherMem, FORM_A, YEAR, OLD_CLASS, OLD_YEAR]);

  // The guardian watches Alice only.
  const guardianId = (await pool.query(
    `insert into public.guardians (school_id,user_id,full_name,email) values ($1,$2,'Alice Mother','c11-guardian@example.invalid') returning id`,
    [SCHOOL, GUARDIAN])).rows[0].id;
  await pool.query(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship,active) values ($1,$2,$3,'mother',true)`,
    [SCHOOL, ALICE, guardianId]);

  await pool.query("commit");
});

after(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of CLEAN) await pool.query(q, [SCHOOL]);
  for (const q of CLEAN) await pool.query(q, [OTHER_SCHOOL]);
  await pool.query("commit");
  await pool.end();
});

const sameSet = (actual, expected, label) => {
  const a = [...actual].sort();
  const b = [...expected].sort();
  assert.deepEqual(a, b, `${label}: expected ${b.length} row(s), got ${a.length}`);
};

test("S6C11-1 a school admin holding students.view still sees every pupil", async () => {
  const ids = await asUser(ADMIN, visible);
  sameSet(ids, [ALICE, BOB, CAROL, DAVE, ERIN, OLD_PUPIL], "school admin");
});

test("S6C11-2 a teacher sees only the pupils of the class they are assigned to", async () => {
  const ids = await asUser(TEACHER, visible);
  // Form A this year, Form Old last year. Carol (Form B), Dave (Form B, left),
  // Erin (no enrolment) are not theirs.
  assert.ok(ids.includes(ALICE) && ids.includes(BOB), "the teacher's own Form A pupils must be visible");
  assert.ok(!ids.includes(CAROL), "a pupil in another class must not be visible");
  assert.ok(!ids.includes(ERIN), "a pupil with no placement must not be visible");
});

test("S6C11-3 a teacher keeps the class list they taught, after those pupils moved on", async () => {
  const ids = await asUser(TEACHER, visible);
  // OLD_PUPIL's placement is `completed` in OLD_CLASS, which the teacher taught
  // in 2025. A teacher needs the class list they taught.
  assert.ok(ids.includes(OLD_PUPIL),
    "a completed placement in a class the teacher taught must stay visible");
  // A pupil who LEFT that class is explicitly excluded.
  assert.ok(!ids.includes(DAVE), "a pupil whose placement ended as `left` must not be visible");
});

test("S6C11-4 a guardian sees their own children and nobody else's", async () => {
  const ids = await asUser(GUARDIAN, visible);
  sameSet(ids, [ALICE], "guardian");
});

test("S6C11-5 a leadership role that also holds `teacher` keeps the school-wide view", async () => {
  // The is_teaching_only carve-out: a headmaster who teaches is not
  // teaching-only, so `students.view` is school-wide for them. A first draft of
  // this fix would have restricted them to their own classes.
  const ids = await asUser(LEADER_TEACHER, visible);
  sameSet(ids, [ALICE, BOB, CAROL, DAVE, ERIN, OLD_PUPIL], "headmaster who teaches");
});

test("S6C11-6 a member with no students.view sees nothing (no escalation)", async () => {
  // Holds an `accountant` role with `finance.view` only. The old policy answered
  // false; the new one must too.
  const ids = await asUser(OUTSIDER, visible);
  sameSet(ids, [], "accountant without students.view");
});

test("S6C11-7 a member of another school sees none of this school's pupils", async () => {
  const ids = await asUser(OTHER_ADMIN, visible);
  // They hold students.view — but in a different school.
  sameSet(ids, [], "admin of another school");
});

test("S6C11-8 nobody with no membership at all can read a pupil", async () => {
  const ids = await asUser(STRANGER, visible);
  sameSet(ids, [], "signed-in stranger");
});

test("S6C11-9 the list query no longer pays a per-row function call", async () => {
  // The measured defect was 3.79 ms per candidate row. This seeds a school big
  // enough for the per-row cost to dominate and asserts a page is fast — the
  // bound is deliberately generous (a per-row policy took seconds here).
  const BULK = 1200;
  const bulkSchool = "00000000-0000-4000-8000-000000d11003";
  const bulkUser = "00000000-0000-4000-8000-000000d11017";
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of CLEAN) await pool.query(q, [bulkSchool]);
  await pool.query("commit");
  try {
    await pool.query("begin");
    await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'Bulk School','s6-c11-bulk','secondary','active')`, [bulkSchool]);
    await pool.query(`insert into public.school_settings (school_id) values ($1)`, [bulkSchool]);
    // the capacity guard refuses pupils beyond the plan, so subscribe first
    await pool.query(`insert into public.school_subscriptions (school_id,plan_key,status) values ($1,'growth','active')
      on conflict (school_id) do update set plan_key = 'growth'`, [bulkSchool]);
    const by = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [bulkSchool])).rows[0].id;
    const cls = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form 1','secondary',1) returning id`, [bulkSchool])).rows[0].id;
    await pool.query("commit");

    await pool.query("begin");
    await pool.query(`insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
      select $1,'Bulk'||g,'Pupil'||g,'male','2011-01-01','active','B'||g from generate_series(1,$2) g`, [bulkSchool, BULK]);
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
      select $1, s.id, $2, $3, current_date - 30, 'enrolled' from public.students s where s.school_id = $1`, [bulkSchool, by, cls]);
    await pool.query(`insert into auth.users (id,email) values ($1,'c11-bulk@example.invalid') on conflict do nothing`, [bulkUser]);
    const mem = (await pool.query(`insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`, [bulkSchool, bulkUser])).rows[0].id;
    const roleId = (await pool.query(`insert into public.roles (school_id,key,name) values ($1,'school_admin','Admin') returning id`, [bulkSchool])).rows[0].id;
    await pool.query(`insert into public.role_permissions (school_id,role_id,permission_id)
      select $1,$2,p.id from public.permissions p where p.key = 'students.view'`, [bulkSchool, roleId]);
    await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [bulkSchool, mem, roleId]);
    await pool.query("commit");

    const page = `select s.id from public.students s where s.school_id = $1
      order by lower(s.last_name), lower(s.first_name), s.id limit 20`;
    const started = process.hrtime.bigint();
    const rows = await asUser(bulkUser, async (c) => {
      // warm, then time — the first page of a 1,200-pupil school
      await c.query(page, [bulkSchool]);
      return (await c.query(page, [bulkSchool])).rows;
    });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(rows.length, 20, "a page of 20 pupils");
    assert.ok(ms < 1000,
      `a page of a ${BULK}-pupil school took ${ms.toFixed(0)} ms; a per-row policy cost seconds here`);
  } finally {
    await pool.query("begin");
    await pool.query("set local session_replication_role = replica");
    for (const q of CLEAN) await pool.query(q, [bulkSchool]);
    await pool.query(`delete from public.school_subscriptions where school_id = $1`, [bulkSchool]).catch(() => {});
    await pool.query(`delete from public.school_plan_usage where school_id = $1`, [bulkSchool]).catch(() => {});
    await pool.query("commit");
  }
});
