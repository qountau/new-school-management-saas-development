/**
 * Section 4, cycle 3 — finding C3-01: marks could be entered for a pupil you do not teach.
 *
 * MEASURED BEFORE THE FIX on a fresh database: a teacher assigned only to Form 1 inserted an
 * exam result for a Form 2 pupil, and it was ACCEPTED.
 *
 * Reading was narrowed in cycle 2 (C2-02); writing was not, and writing is the worse half — a
 * forged mark is indistinguishable from a real one in a published report card.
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
const refused = async (promise) => {
  try {
    await promise;
    return false;
  } catch {
    return true;
  }
};

const U = {};
let A, exam, mine, theirs, subject;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "owner", "teacher", "academic"]) {
    U[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[n], `c3-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `C3 ${tag}`, `c3-${tag}`, "primary"])).rows[0].s;
  const role = async (k) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, k])).rows[0].id;
  // The user's email is the name it was created under, not the role key.
  for (const [who, name, key] of [[U.teacher, "teacher", "teacher"], [U.academic, "academic", "academic_officer"]]) {
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c3-${name}.${tag}@s4.test.local`, await role(key)]);
  }

  const year = (await q(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-05','2026-12-04',true) returning id`, [A])).rows[0].id;
  const mkClass = async (n) => (await q(`insert into public.classes (school_id,name,level_group,level_order) values ($1,$2,'primary',1) returning id`, [A, n])).rows[0].id;
  const classA = await mkClass("Form 1");
  const classB = await mkClass("Form 2");
  subject = (await q("insert into public.subjects (school_id,name,code) values ($1,'Maths','MTH') returning id", [A])).rows[0].id;
  await q("insert into public.class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)", [A, classA, subject]);
  await q("insert into public.class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)", [A, classB, subject]);

  const membership = (await q("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.teacher])).rows[0].id;
  await q(`insert into public.teacher_assignments (school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
      values ($1,$2,$3,$4,$5,true)`, [A, year, membership, classA, subject]);

  const mk = async (first, cls) => {
    const id = randomUUID();
    await q(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status)
        values ($1,$2,$3,$4,'P','female','2015-03-01','active')`, [id, A, `ADM-${randomUUID().slice(0, 8)}`, first]);
    await q(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status,enrolled_on)
        values ($1,$2,$3,$4,'enrolled','2026-01-05')`, [A, id, year, cls]);
    return id;
  };
  mine = await mk("Mine", classA);
  theirs = await mk("Theirs", classB);
  exam = (await q(`insert into public.exams (school_id,academic_year_id,name,kind,held_on,max_marks,status)
      values ($1,$2,'Midterm','midterm','2026-12-01',100,'draft') returning id`, [A, year])).rows[0].id;
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

// NO `returning id`. MEASURED, and it cost me the first version of this suite: an INSERT with
// RETURNING is validated against the SELECT policy for the returned row, so `returning id`
// made the READ policy answer instead of the WRITE policy. With the write guard deliberately
// neutralised the test still passed, because reading the forged row was refused — the insert
// itself had been accepted. Whether the row landed is checked by the owner connection.
const enterMark = (user, student, marks = 88) =>
  as(user, `insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by)
     values ($1,$2,$3,$4,$5,true,$6)`, [A, exam, student, subject, marks, user]);
const markCount = async (student) =>
  (await q("select count(*)::int n from public.exam_results where student_id=$1", [student])).rows[0].n;

test("C3-1 positive control: a teacher enters a mark for their own pupil", async () => {
  await enterMark(U.teacher, mine, 88);
  assert.equal(await markCount(mine), 1, "the teacher cannot enter a mark for a pupil in their own class");
});

test("C3-2 a teacher CANNOT enter a mark for a pupil in another class", async () => {
  assert.equal(await refused(enterMark(U.teacher, theirs, 91)), true,
    "a teacher inserted a mark for a pupil they do not teach");
  const forged = (await q("select count(*)::int n from public.exam_results where student_id=$1", [theirs])).rows[0].n;
  assert.equal(forged, 0, "the forged mark was written");
});

test("C3-3 a teacher cannot attribute a mark to a colleague", async () => {
  // The claim "the policy rejects entered_by = somebody else" is NOT what protects this: the
  // BEFORE INSERT trigger rewrites `new.entered_by := coalesce(auth.uid(), new.entered_by)`, so
  // a forged value is replaced before the policy is consulted. My first version of this test
  // asserted the insert would fail and stayed red once the policy was right — the insert
  // SUCCEEDS, with the teacher's own id.
  //
  // What must be true is the outcome: the stored attribution is the caller, never the name
  // they typed.
  await as(U.teacher, `insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by)
     values ($1,$2,$3,$4,99,true,$5)`, [A, exam, mine, subject, U.academic]);
  const stored = (await q("select entered_by from public.exam_results where school_id=$1 and student_id=$2 and is_current", [A, mine])).rows[0];
  assert.equal(stored.entered_by, U.teacher, "a mark was stored as entered by a colleague");
});

test("C3-4 an academic officer keeps the school-wide marking right", async () => {
  await enterMark(U.academic, theirs, 77);
  assert.equal(await markCount(theirs), 1, "the academic officer cannot enter marks for a pupil in any class");
});
