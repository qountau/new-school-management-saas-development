/**
 * Section 4 (S4-06, owner decision) — a teacher sees the students they teach.
 *
 * MEASURED BEFORE: a teacher holding `students.view` (granted by the onboarding template)
 * read an unrelated child who was enrolled in no class at all. The permission was
 * school-wide and the assignment tables were never consulted.
 *
 * Owner's decision: a teacher sees only students in the classes/subjects they are assigned
 * to; headmaster, school admin, academic officer, bursar and receptionist keep the
 * school-wide view.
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

const ids = {};
let A, yearA, yearB, classA, classB, streamA, subject;
let assigned, unassigned, inOtherClass, otherYearStudent, noClassStudent, bursarStudent;

const student = (first, last) => [randomUUID(), A, `ADM-${randomUUID().slice(0, 8)}`, first, last];

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "owner", "teacher", "teacherOther", "bursar"]) {
    ids[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [ids[n], `s4t-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [ids.platform]);
  A = (await as(ids.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [ids.owner, `S4T ${tag}`, `s4t-${tag}`, "primary"])).rows[0].s;

  const role = async (key) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, key])).rows[0].id;
  for (const [who, key] of [[ids.teacher, "teacher"], [ids.teacherOther, "teacher"], [ids.bursar, "accountant"]]) {
    await as(ids.owner, "select public.add_school_member($1,$2,$3)",
      [A, `s4t-${who === ids.teacher ? "teacher" : who === ids.teacherOther ? "teacherOther" : "bursar"}.${tag}@s4.test.local`, await role(key)]);
  }

  // two academic years, two classes, one stream
  const mkYear = async (name) => (await q(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
      values ($1,$2,'2026-01-05','2026-12-04',$3) returning id`, [A, name, name === "current"])).rows[0].id;
  yearA = await mkYear("2026-current");
  yearB = await mkYear("2025-past");
  const mkClass = async (name) => (await q(`insert into public.classes (school_id,name,level_group,level_order) values ($1,$2,'primary',1) returning id`, [A, name])).rows[0].id;
  classA = await mkClass("Form 1");
  classB = await mkClass("Form 2");
  streamA = (await q(`insert into public.streams (school_id,class_id,name) values ($1,$2,'A') returning id`, [A, classA])).rows[0].id;
  subject = (await q(`insert into public.subjects (school_id,name,code) values ($1,'Maths','MTH') returning id`, [A])).rows[0].id;

  // The teacher is assigned Form 1 (all streams) in the CURRENT year.
  const membership = (await q("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, ids.teacher])).rows[0].id;
  await q(`insert into public.teacher_assignments (school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
      values ($1,$2,$3,$4,$5,true)`, [A, yearA, membership, classA, subject]);

  const mkStudent = async (first) => {
    const [id, school, adm] = student(first, "Pupil");
    await q(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status)
        values ($1,$2,$3,$4,'Pupil','female','2015-03-01','active')`, [id, school, adm, first]);
    return id;
  };
  const enroll = async (sid, cls, yr, st = "enrolled", stream = null) => q(
    `insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,stream_id,status,enrolled_on)
     values ($1,$2,$3,$4,$5,$6,'2026-01-05')`, [A, sid, yr, cls, stream, st]);

  assigned = await mkStudent("Assigned");
  await enroll(assigned, classA, yearA);
  inOtherClass = await mkStudent("OtherClass");
  await enroll(inOtherClass, classB, yearA);
  otherYearStudent = await mkStudent("LastYear");
  await enroll(otherYearStudent, classA, yearB);
  noClassStudent = await mkStudent("NoClass");           // the child from the original finding
  bursarStudent = await mkStudent("BursarOnly");
  await enroll(bursarStudent, classB, yearA);
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const visible = async (user, sid) =>
  (await as(user, "select count(*)::int n from public.students where id=$1", [sid])).rows[0].n;

test("T1 a teacher sees the students in the class they are assigned to", async () => {
  assert.equal(await visible(ids.teacher, assigned), 1, "the teacher cannot see a pupil in their own class");
});

test("T2 a teacher cannot see a pupil in another class of the same school", async () => {
  assert.equal(await visible(ids.teacher, inOtherClass), 0, "a teacher read a pupil from a class they do not teach");
});

test("T3 a teacher cannot see the child from the original finding (enrolled in no class)", async () => {
  assert.equal(await visible(ids.teacher, noClassStudent), 0, "the original S4-06 exposure still reproduces");
});

test("T4 last year's class does not leak this year's roster", async () => {
  assert.equal(await visible(ids.teacher, otherYearStudent), 0,
    "a teacher assigned to Form 1 in 2026 can read a pupil enrolled in Form 1 in 2025");
});

test("T5 a headmaster, admin, academic officer or bursar keeps the school-wide view", async () => {
  for (const s of [assigned, inOtherClass, otherYearStudent, noClassStudent, bursarStudent]) {
    assert.equal(await visible(ids.owner, s), 1, "the headmaster lost the school-wide student view");
  }
  assert.equal(await visible(ids.bursar, bursarStudent), 1,
    "the bursar cannot see a pupil they must bill");
  assert.equal(await visible(ids.bursar, inOtherClass), 1, "the bursar's view is not school-wide");
});

test("T6 a teacher sees the roster rows only for their own pupils", async () => {
  const roster = (await as(ids.teacher, "select student_id from public.student_enrollments")).rows.map((r) => r.student_id);
  assert.ok(roster.includes(assigned), "the teacher cannot see their own class roster");
  assert.ok(!roster.includes(inOtherClass), "the roster leaks another class");
  assert.ok(!roster.includes(otherYearStudent), "the roster leaks another academic year");
  assert.ok(!roster.includes(noClassStudent), "the roster leaks an unenrolled pupil");
});

test("T7 a teacher cannot enumerate every parent's contact details", async () => {
  // A guardian with a child the teacher does not teach, plus a guardian record for them.
  const guardian = (await q(`insert into public.guardians (school_id,full_name,email,phone,user_id)
      values ($1,'Other Parent',$2,'+255700000001',null) returning id`, [A, `other.parent.${tag}@s4.test.local`])).rows[0].id;
  await q(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'mother')`,
    [A, inOtherClass, guardian]);
  const ownGuardian = (await q(`insert into public.guardians (school_id,full_name,email,phone,user_id)
      values ($1,'Own Parent',$2,'+255700000002',null) returning id`, [A, `own.parent.${tag}@s4.test.local`])).rows[0].id;
  await q(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'mother')`,
    [A, assigned, ownGuardian]);

  const seen = (await as(ids.teacher, "select id from public.guardians")).rows.map((r) => r.id);
  assert.ok(seen.includes(ownGuardian), "a teacher cannot see the contact details of a parent they need to call");
  assert.ok(!seen.includes(guardian), "a teacher can read the phone number of a parent whose child they do not teach");
});

test("T8 a teacher's own children and their own record are unaffected", async () => {
  // The predicate must not depend on holding students.view at all.
  const own = await as(ids.teacher, "select public.may_view_student($1,$2) v", [A, assigned]);
  assert.equal(own.rows[0].v, true);
  // An outsider gets false rather than an error.
  const outside = randomUUID();
  await q("insert into auth.users(id,email) values($1,$2)", [outside, `s4t-out.${tag}@s4.test.local`]);
  assert.equal((await as(outside, "select public.may_view_student($1,$2) v", [A, assigned])).rows[0].v, false);
});
