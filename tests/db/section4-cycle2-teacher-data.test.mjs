/**
 * Section 4, cycle 2 — after the owner's teacher-scoping decision, does the child's DATA
 * still leak?
 *
 * Cycle 1 narrowed `students` (and the enrollment/guardian tables) so a teacher only sees the
 * pupils in classes they are assigned to. That is a fix at the level of the person record.
 * This suite asks the next question: the teacher still holds `attendance.view` and
 * `results.view`, and those policies ask only "does this person hold the permission" — not
 * "is this the teacher of this child".
 *
 * MEASURED BEFORE THE FIX in this cycle:
 *   a teacher assigned to Form 1 could read ATTENDANCE (and published results) for a pupil in
 *   Form 2, by id, in the same school.
 *
 * That is the same class of defect as S4-06 — a permission that answers "what" but not
 * "whose" — one table further down.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);
const root = new pg.Client({ connectionString: DB });
let tenant;

const q = (sql, p) => root.query(sql, p);
async function as(user, sql, params = []) {
  await tenant.query("begin");
  try {
    await tenant.query("set local role authenticated");
    await tenant.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const r = await tenant.query(sql, params);
    await tenant.query("commit");
    return r;
  } catch (e) {
    await tenant.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await tenant.query("reset role").catch(() => undefined);
    await tenant.query("select set_config('request.jwt.claim.sub','',true)").catch(() => undefined);
  }
}

const U = {};
let A, year, classA, classB, mine, theirs, teacherM, subject;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "owner", "teacher"]) {
    U[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[n], `c2-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `C2 ${tag}`, `c2-${tag}`, "primary"])).rows[0].s;
  const role = async (k) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, k])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c2-teacher.${tag}@s4.test.local`, await role("teacher")]);

  year = (await q(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
      values ($1,'2026','2026-01-05','2026-12-04',true) returning id`, [A])).rows[0].id;
  const mkClass = async (n) => (await q(`insert into public.classes (school_id,name,level_group,level_order) values ($1,$2,'primary',1) returning id`, [A, n])).rows[0].id;
  classA = await mkClass("Form 1");
  classB = await mkClass("Form 2");
  subject = (await q("insert into public.subjects (school_id,name,code) values ($1,'Maths','MTH') returning id", [A])).rows[0].id;
  const membership = (await q("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.teacher])).rows[0].id;
  await q(`insert into public.teacher_assignments (school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
      values ($1,$2,$3,$4,$5,true)`, [A, year, membership, classA, subject]);

  const mk = async (first) => {
    const id = randomUUID();
    await q(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status)
        values ($1,$2,$3,$4,'Pupil','female','2015-03-01','active')`, [id, A, `ADM-${randomUUID().slice(0, 8)}`, first]);
    return id;
  };
  mine = await mk("Mine");
  theirs = await mk("Theirs");
  await q(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status,enrolled_on)
      values ($1,$2,$3,$4,'enrolled','2026-01-05')`, [A, mine, year, classA]);
  await q(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status,enrolled_on)
      values ($1,$2,$3,$4,'enrolled','2026-01-05')`, [A, theirs, year, classB]);

  const mkSession = async (cls) => (await q(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
      values ($1,$2,'2026-03-02',$3) returning id`, [A, cls, U.teacher])).rows[0].id;
  const sessionA = await mkSession(classA);
  const sessionB = await mkSession(classB);
  for (const [student, session] of [[mine, sessionA], [theirs, sessionB]]) {
    await q(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by)
        values ($1,$2,$3,'present',$4)`, [A, session, student, U.teacher]);
  }
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

test("C2-1 positive control: the teacher reads attendance for their OWN pupil", async () => {
  const mineRows = (await as(U.teacher, "select count(*)::int n from public.attendance_records where student_id=$1", [mine])).rows[0].n;
  assert.equal(mineRows, 1, "the teacher cannot read attendance for a pupil in their class");
});

test("C2-2 the teacher cannot read attendance for a pupil in another class", async () => {
  const theirRows = (await as(U.teacher, "select count(*)::int n from public.attendance_records where student_id=$1", [theirs])).rows[0].n;
  assert.equal(theirRows, 0, "a teacher read another class's attendance records");
});

test("C2-3 an unfiltered scan does not expose other classes either", async () => {
  const rows = (await as(U.teacher, "select student_id from public.attendance_records")).rows.map((r) => r.student_id);
  assert.ok(rows.includes(mine), "the scan lost the teacher's own class");
  assert.ok(!rows.includes(theirs), "an unfiltered scan leaks another class's attendance");
});

test("C2-5 the same rule holds for exam results", async () => {
  const exam = (await q(`insert into public.exams (school_id,academic_year_id,name,kind,held_on,max_marks,status)
      values ($1,$2,'Midterm','midterm','2026-06-01',100,'published') returning id`, [A, year])).rows[0].id;
  for (const sid of [mine, theirs]) {
    await q(`insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by)
        values ($1,$2,$3,$4,72,true,$5)`, [A, exam, sid, subject, U.teacher]);
  }
  const mineRows = (await as(U.teacher, "select count(*)::int n from public.exam_results where student_id=$1", [mine])).rows[0].n;
  const theirRows = (await as(U.teacher, "select count(*)::int n from public.exam_results where student_id=$1", [theirs])).rows[0].n;
  assert.equal(mineRows, 1, "the teacher cannot read marks for a pupil in their class");
  assert.equal(theirRows, 0, "a teacher read another class's marks");
  assert.equal((await as(U.owner, "select count(*)::int n from public.exam_results where student_id=$1", [theirs])).rows[0].n, 1,
    "the headmaster lost the school-wide results view");
});

test("C2-4 headmaster and school admin keep the school-wide view", async () => {
  assert.equal((await as(U.owner, "select count(*)::int n from public.attendance_records where student_id=$1", [theirs])).rows[0].n, 1,
    "the headmaster lost the school-wide attendance view");
});
