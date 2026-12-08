/**
 * Section 6, cycle 8 — check A (attendance) and required regression scenarios 2 and 4.
 *
 * The brief names four attendance risks: duplicate sessions, late edits, corrections, and
 * concurrent teachers. MEASURED against the live schema and functions:
 *
 *  - A duplicate session for (school, class, stream, date) is impossible: `attendance_sessions_unique`
 *    is a unique index over `coalesce(stream_id, <nil uuid>)`. The coalesce is what makes it work —
 *    a plain unique constraint would let two "whole class" sessions through, because in SQL two
 *    NULLs are distinct.
 *  - Late edits cannot bypass the audit trail: `authenticated` holds SELECT and INSERT on
 *    `attendance_records` and NO UPDATE grant. The only way to change a mark is
 *    `correct_attendance()`, which locks the row, refuses a no-op, and writes an
 *    `attendance_corrections` row with the reason.
 *  - A correction cannot be applied twice concurrently: the function takes `for update` on the
 *    record, so the second caller sees the already-corrected status.
 *
 * This test proves each of those against the database rather than reading the migration.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });
const SCHOOL = "00000000-0000-4000-8000-000000700001";
const USER = "00000000-0000-4000-8000-000000700002";
const ROLE = "00000000-0000-4000-8000-000000700003";
let CLASS, OTHER_CLASS, YEAR, STUDENT, SESSION;

const asUser = (c) => c.query("select set_config('request.jwt.claim.sub', $1, true)", [USER]);

// The fixture schools are fixed UUIDs. If an earlier run was killed before `after()` ran, its rows
// are still there; sweep them first so the test is re-runnable rather than single-use.
const FIXTURE_CLEANUP = [
  "delete from public.audit_logs where school_id = $1",
  "delete from public.attendance_corrections where school_id = $1",
  "delete from public.attendance_records where school_id = $1",
  "delete from public.attendance_sessions where school_id = $1",
  "delete from public.student_enrollments where school_id = $1",
  "delete from public.students where school_id = $1",
  "delete from public.academic_years where school_id = $1",
  "delete from public.classes where school_id = $1",
  "delete from public.membership_roles where school_id = $1",
  "delete from public.school_memberships where school_id = $1",
  "delete from public.role_permissions where school_id = $1",
  "delete from public.roles where school_id = $1",
  "delete from public.school_settings where school_id = $1",
  // cycle 17 (S6-25): school_plan_usage is a RUNNING COUNTER moved by
  // _adjust_capacity(), not a figure derived from the pupil rows, and its
  // decrement is an UPDATE that matches nothing once the row is gone. This
  // fixture uses a fixed school id, so without clearing it the count ratchets up
  // every run until inserts fail with 54000 "Plan capacity limit reached".
  "delete from public.school_plan_usage where school_id = $1",
  "delete from public.school_subscriptions where school_id = $1",
  "delete from public.schools where id = $1",
];

before(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of FIXTURE_CLEANUP) await pool.query(q, [SCHOOL]);
  await pool.query("commit");
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'Attendance School','s6-att','primary','active')`, [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1) on conflict do nothing`, [SCHOOL]);
  await pool.query(`insert into auth.users (id, email) values ($1,'s6-att@example.invalid') on conflict do nothing`, [USER]);
  await pool.query(`insert into public.roles (id, school_id, key, name) values ($1,$2,'s6_att','S6 attendance') on conflict do nothing`, [ROLE, SCHOOL]);
  await pool.query(
    `insert into public.role_permissions (school_id, role_id, permission_id)
     select $1,$2,p.id from public.permissions p where p.key in ('attendance.record','attendance.correct','attendance.view')
     on conflict do nothing`, [SCHOOL, ROLE]);
  const mem = (await pool.query(`insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`, [SCHOOL, USER])).rows[0].id;
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, mem, ROLE]);
  CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form One','secondary',1) returning id`, [SCHOOL])).rows[0].id;
  OTHER_CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form Two','secondary',2) returning id`, [SCHOOL])).rows[0].id;
  YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [SCHOOL])).rows[0].id;
  STUDENT = (await pool.query(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,'Amina','Bakari','female','2015-01-01','active','ATT1') returning id`, [SCHOOL])).rows[0].id;
  // Enrolled since the start of the fixture's window: later cycles made eligibility an as-of-date
  // question, and two of the registers below are dated yesterday. An enrolment starting today would
  // legitimately refuse those, which would test the wrong thing.
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
    values ($1,$2,$3,$4,current_date - 30,'enrolled')`, [SCHOOL, STUDENT, YEAR, CLASS]);
  SESSION = (await pool.query(
    `insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by) values ($1,$2,current_date,$3) returning id`,
    [SCHOOL, CLASS, USER])).rows[0].id;
  await pool.query(
    `insert into public.attendance_records (school_id,session_id,student_id,status,marked_by) values ($1,$2,$3,'present',$4)`,
    [SCHOOL, SESSION, STUDENT, USER]);
  await pool.query("commit");
});

after(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of FIXTURE_CLEANUP) await pool.query(q, [SCHOOL]);
  await pool.query("commit");
  await pool.end();
});

test("S6C8-1 a duplicate session for the same class and date is refused", async () => {
  await assert.rejects(
    () => pool.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by) values ($1,$2,current_date,$3)`,
      [SCHOOL, CLASS, USER]),
    (e) => e.code === "23505",
    "a second register for the same class and day was accepted");
});

test("S6C8-2 a duplicate is refused even with a NULL stream, which a plain unique would allow", async () => {
  // Both rows have stream_id = NULL. `unique (school_id, class_id, stream_id, attendance_date)`
  // would permit this because NULLs are distinct; the index coalesces to a sentinel.
  const first = await pool.query(
    `select count(*)::int n from public.attendance_sessions where school_id=$1 and class_id=$2 and attendance_date=current_date and stream_id is null`, [SCHOOL, CLASS]);
  assert.equal(first.rows[0].n, 1);
  await assert.rejects(
    () => pool.query(`insert into public.attendance_sessions (school_id,class_id,stream_id,attendance_date,taken_by) values ($1,$2,null,current_date,$3)`,
      [SCHOOL, CLASS, USER]),
    (e) => e.code === "23505");
});

test("S6C8-3 a mark cannot be changed without the correction function", async () => {
  // `authenticated` has no UPDATE grant. A caller that tries to edit the row directly is refused by
  // the privilege system, not by a policy that could be relaxed.
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await asUser(c);
    await assert.rejects(
      () => c.query("update public.attendance_records set status='absent' where school_id=$1 and student_id=$2", [SCHOOL, STUDENT]),
      (e) => e.code === "42501",
      "a direct edit of an attendance mark was permitted, bypassing the correction audit trail");
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
});

test("S6C8-4 a correction records the old status, the new one, the reason and the actor", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin"); await asUser(c);
    const rec = (await c.query("select id, status from public.attendance_records where school_id=$1 and student_id=$2", [SCHOOL, STUDENT])).rows[0];
    assert.equal(rec.status, "present");
    const id = (await c.query("select public.correct_attendance($1,$2,'absent','Called in sick; parent phoned the office') as id",
      [SCHOOL, rec.id])).rows[0].id;
    const corr = (await c.query("select old_status,new_status,reason,corrected_by from public.attendance_corrections where id=$1", [id])).rows[0];
    assert.deepEqual([corr.old_status, corr.new_status], ["present", "absent"]);
    assert.match(corr.reason, /parent phoned/);
    assert.equal(String(corr.corrected_by), USER);
    // And the mark itself moved.
    const now = (await c.query("select status from public.attendance_records where id=$1", [rec.id])).rows[0].status;
    assert.equal(now, "absent");
    await c.query("commit");
  } finally { await c.query("rollback").catch(() => {}); c.release(); }
});

test("S6C8-5 a correction to the status the record already has is refused, not recorded as a change", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin"); await asUser(c);
    const rec = (await c.query("select id, status from public.attendance_records where school_id=$1 and student_id=$2", [SCHOOL, STUDENT])).rows[0];
    await assert.rejects(
      () => c.query("select public.correct_attendance($1,$2,$3,'No actual change here')", [SCHOOL, rec.id, rec.status]),
      (e) => e.code === "22023",
      "a no-op correction was recorded, polluting the audit trail with an event that changed nothing");
  } finally { await c.query("rollback").catch(() => {}); c.release(); }
});

test("S6C8-6 two concurrent corrections cannot both apply to one record", async () => {
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query("begin"); await asUser(a);
    const rec = (await a.query("select id, status from public.attendance_records where school_id=$1 and student_id=$2", [SCHOOL, STUDENT])).rows[0];
    const other = rec.status === "present" ? "late" : "present";
    const before = (await a.query("select count(*)::int n from public.attendance_corrections where record_id=$1", [rec.id])).rows[0].n;

    // A takes the row lock first. B's correction must block on that lock rather than read a stale
    // status; once A commits, B sees the new value and is refused as a no-op.
    await a.query("select public.correct_attendance($1,$2,$3,'First corrector wins this record')", [SCHOOL, rec.id, other]);

    await b.query("begin"); await asUser(b);
    let settled = null;
    const bCall = b.query("select public.correct_attendance($1,$2,$3,'Second corrector should lose')", [SCHOOL, rec.id, other])
      .then(() => { settled = "accepted"; }, (e) => { settled = e.code; });

    // Give B time to reach the lock, then release it.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(settled, null, "the second correction did not wait for the row lock");
    await a.query("commit");
    await bCall;
    assert.equal(settled, "22023", `second corrective write settled as ${settled}, not a no-op refusal`);

    const after = (await pool.query("select count(*)::int n from public.attendance_corrections where record_id=$1", [rec.id])).rows[0].n;
    assert.equal(after - before, 1, `expected exactly one new correction row, found ${after - before}`);
    const status = (await pool.query("select status from public.attendance_records where id=$1", [rec.id])).rows[0].status;
    assert.equal(status, other, "the record does not hold the first corrector's value");
  } finally {
    await a.query("rollback").catch(() => {});
    await b.query("rollback").catch(() => {});
    a.release();
    b.release();
  }
});

test("S6C8-7 a mark cannot be recorded into another class's register (S6-12)", async () => {
  // The register page lists whoever was enrolled when it was rendered. If an enrolment changes in
  // between, `saveAttendance` would write a row for a student who is not in that class. Before the
  // guard this insert succeeded and the mark counted towards the wrong class.
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated"); await asUser(c);
    const other = (await c.query(
      `insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by) values ($1,$2,current_date,$3) returning id`,
      [SCHOOL, OTHER_CLASS, USER])).rows[0].id;
    await c.query("savepoint s");
    await assert.rejects(
      () => c.query(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by) values ($1,$2,$3,'present',$4)`,
        [SCHOOL, other, STUDENT, USER]),
      (e) => e.code === "42501",
      "a mark was accepted into a register for a class the student is not enrolled in");
    await c.query("rollback to savepoint s");
    await c.query("rollback");
  } finally { await c.query("rollback").catch(() => {}); c.release(); }
});

test("S6C8-8 the student's own register still accepts the mark", async () => {
  // The guard must refuse the wrong class without refusing the right one; a predicate that returns
  // false for everything would pass S6C8-7 and break attendance entirely.
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated"); await asUser(c);
    const own = (await c.query(
      `insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by) values ($1,$2,current_date - 1,$3) returning id`,
      [SCHOOL, CLASS, USER])).rows[0].id;
    const rec = (await c.query(
      `insert into public.attendance_records (school_id,session_id,student_id,status,marked_by) values ($1,$2,$3,'present',$4) returning id`,
      [SCHOOL, own, STUDENT, USER])).rows[0].id;
    assert.ok(rec, "a legitimate attendance mark was refused");
    await c.query("rollback");
  } finally { await c.query("rollback").catch(() => {}); c.release(); }
});

test("S6C8-9 an enrolment that is no longer 'enrolled' blocks new marks", async () => {
  // Leaving the school mid-term must stop the register accepting new marks for that student.
  const c = await pool.connect();
  try {
    await c.query("begin");
    // Read the enrolment BEFORE any role switch, so this is an ordinary owner read and a missing
    // row is visible. (A prior bug here updated as `authenticated`, whose policies do not permit it,
    // so the update touched zero rows and the assertion passed for the wrong reason.)
    const before = (await c.query(
      `select id, status from public.student_enrollments where school_id=$1 and student_id=$2 and academic_year_id=$3`,
      [SCHOOL, STUDENT, YEAR])).rows[0];
    assert.ok(before, "the fixture enrolment is missing, so this test would prove nothing");
    assert.equal(before.status, "enrolled");
    // The pupil leaves as of YESTERDAY: the register for the day before is still theirs, yesterday's
    // is not.
    const moved = await c.query(
      `update public.student_enrollments set status='left', ended_on=current_date - 1 where id=$1`, [before.id]);
    assert.equal(moved.rowCount, 1, "the fixture enrolment was not changed");
    const check = (await c.query(
      `select status, ended_on from public.student_enrollments where id=$1`, [before.id])).rows[0];
    assert.equal(check.status, "left", "the enrolment still reads as enrolled");

    await c.query("set local role authenticated"); await asUser(c);
    const own = (await c.query(
      `insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by) values ($1,$2,current_date - 2,$3) returning id`,
      [SCHOOL, CLASS, USER])).rows[0].id;
    // A register dated before the pupil left is still theirs, so the mark is accepted.
    const allowed = (await c.query("select public.attendance_record_matches_enrolment($1,$2,$3) m", [SCHOOL, own, STUDENT])).rows[0].m;
    assert.equal(allowed, true, "a register from while the pupil was enrolled refused them");
    // A register dated after they left is not.
    const later = (await c.query(
      `insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by) values ($1,$2,current_date + 2,$3) returning id`,
      [SCHOOL, CLASS, USER])).rows[0].id;
    await c.query("savepoint s");
    await assert.rejects(
      () => c.query(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by) values ($1,$2,$3,'present',$4)`,
        [SCHOOL, later, STUDENT, USER]),
      (e) => e.code === "42501",
      "a mark was accepted for a student who had already left");
    } finally { await c.query("rollback").catch(() => {}); c.release(); }
});
