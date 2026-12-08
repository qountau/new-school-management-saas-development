// FI-02 / Section 7 — report card scoping.
//
// The brief asks for a DAL that gives a parent only their own child, a teacher only the pupils of
// their assigned classes, and the headmaster/admin any pupil in their school, and for a parent to
// be unable to tamper with the URL to read another family's child. The enforcement lives in SQL
// (20261206000001_report_card_boundary.sql), so this file tests the boundary itself rather than a
// TypeScript wrapper that a future route could forget to call.
//
// The fixture is a real school built through the real onboarding function: one class a teacher is
// assigned to, a second class they are not, two pupils with published marks, and a guardian linked
// to only one of them. Every probe runs in its own savepoint, so a refusal cannot poison the rest.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 20000 });
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = { platform: uid(), owner: uid(), teacher: uid(), parent: uid(), stranger: uid(), outsider: uid() };
const F = {};

async function as(user, sql, params = []) {
  await c.query("savepoint rc");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint rc");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint rc");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

async function refusal(user, sql, params = []) {
  try {
    await as(user, sql, params);
    return null;
  } catch (e) {
    return e;
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(U)) {
    await c.query("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@rc.test`]);
    await c.query("insert into public.profiles(id,full_name) values($1,$2) on conflict (id) do nothing", [id, `RC ${name}`]);
  }
  await c.query("insert into public.platform_admins(user_id) values($1)", [U.platform]);

  F.school = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5) id",
    [U.owner, `Report card ${tag}`, `rc-${tag}`, "primary", "Dodoma"])).rows[0].id;
  F.otherSchool = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5) id",
    [U.outsider, `Other ${tag}`, `rc-other-${tag}`, "primary", "Mwanza"])).rows[0].id;

  const roles = Object.fromEntries((await c.query("select key,id from public.roles where school_id=$1", [F.school])).rows.map((r) => [r.key, r.id]));
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `teacher.${tag}@rc.test`, roles.teacher]);
  // The guardian role is named `parent` in this schema; fall back so the fixture reports clearly
  // if that ever changes rather than failing with an undefined parameter.
  const guardianRole = roles.parent ?? roles.guardian;
  assert.ok(guardianRole, "no guardian/parent role on a new school");
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `parent.${tag}@rc.test`, guardianRole]);

  F.year = (await c.query(
    `insert into public.academic_years(school_id,name,starts_on,ends_on,is_current)
     values($1,'2026','2026-01-01','2026-12-31',true) returning id`, [F.school])).rows[0].id;
  F.term = (await c.query(
    `insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current)
     values($1,$2,'Term 1',1,'2026-01-01','2026-12-31',true) returning id`, [F.school, F.year])).rows[0].id;

  F.classA = (await c.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'Class A','primary',1) returning id", [F.school])).rows[0].id;
  F.classB = (await c.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'Class B','primary',2) returning id", [F.school])).rows[0].id;
  F.subject = (await c.query("insert into public.subjects(school_id,name,code) values($1,'Mathematics','MATH') returning id", [F.school])).rows[0].id;

  const pupil = async (first, last) => (await c.query(
    "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,$2,$3,'female','2016-03-04') returning id",
    [F.school, first, last])).rows[0].id;
  F.alice = await pupil("Alice", "A");
  F.bob = await pupil("Bob", "B");

  await c.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)", [F.school, F.alice, F.year, F.classA]);
  await c.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)", [F.school, F.bob, F.year, F.classB]);

  F.exam = (await c.query(
    `insert into public.exams(school_id,academic_year_id,term_id,name,kind,held_on,max_marks,status,created_by)
     values($1,$2,$3,'Midterm','exam','2026-06-01',100,'published',$4) returning id`,
    [F.school, F.year, F.term, U.owner])).rows[0].id;
  const mark = (student, marks) => c.query(
    "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values($1,$2,$3,$4,$5,true,$6)",
    [F.school, F.exam, student, F.subject, marks, U.teacher]);
  await mark(F.alice, 72);
  await mark(F.bob, 48);

  // The teacher is assigned to Class A only.
  F.teacherMembership = (await c.query("select id from public.school_memberships where school_id=$1 and user_id=$2", [F.school, U.teacher])).rows[0].id;
  await c.query(
    `insert into public.teacher_assignments(school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
     values($1,$2,$3,$4,$5,true)`, [F.school, F.year, F.teacherMembership, F.classA, F.subject]);

  // The parent is the guardian of Bob only.
  F.guardian = (await c.query("insert into public.guardians(school_id,full_name,user_id) values($1,'Bob Parent',$2) returning id", [F.school, U.parent])).rows[0].id;
  await c.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship,active) values($1,$2,$3,'father',true)", [F.school, F.bob, F.guardian]);

  // A pupil in the other school, to prove the tenant boundary is on the same function.
  const otherStudent = (await c.query(
    "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Zawadi','Z','female','2016-01-01') returning id",
    [F.otherSchool])).rows[0].id;
  F.otherStudent = otherStudent;
});

after(async () => {
  await c.query("rollback").catch(() => undefined);
  await c.end();
});

const card = (user, school, student, term = null) => as(user, "select public.report_card($1,$2,$3) r", [school, student, term]);
const teacherCard = (user, school, student, term = null) => as(user, "select public.report_card_for_teacher($1,$2,$3) r", [school, student, term]);

describe("FI-02 the report itself", () => {
  test("returns the pupil, the subject line and the class-scoped position", async () => {
    const r = (await card(U.owner, F.school, F.alice)).rows[0].r;
    assert.equal(r.student.id, F.alice);
    assert.equal(r.student.class_name, "Class A");
    assert.equal(r.subjects.length, 1);
    assert.equal(r.subjects[0].subject, "Mathematics");
    assert.equal(r.subjects[0].marks, 72);
    assert.equal(r.subjects[0].percentage, 72);
    // Alice is alone in Class A, so she is first of one — not compared with Class B.
    assert.equal(r.overall.rank, 1);
    assert.equal(r.overall.cohort_size, 1);
    assert.equal(r.overall.total_marks, 72);
    assert.equal(r.overall.max_marks, 100);
    assert.equal(r.overall.percentage, 72);
  });

  test("a named term narrows the report to that term's papers", async () => {
    const named = (await card(U.owner, F.school, F.alice, F.term)).rows[0].r;
    assert.equal(named.subjects.length, 1);
    assert.equal(named.overall.total_marks, 72);

    // A term with no published marks produces an empty card, not the previous term's figures.
    const term2 = (await c.query(
      `insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current)
       values($1,$2,'Term 2',2,'2026-05-01','2026-12-31',false) returning id`, [F.school, F.year])).rows[0].id;
    const empty = (await card(U.owner, F.school, F.alice, term2)).rows[0].r;
    assert.deepEqual(empty.subjects, []);
    assert.equal(empty.overall, null);
  });

  test("ties share a position (S6-13)", async () => {
    // Put Bob in Alice's class with the same mark: both must be first of two.
    await c.query("update public.student_enrollments set class_id=$1 where school_id=$2 and student_id=$3", [F.classA, F.school, F.bob]);
    await c.query("update public.exam_results set marks=72 where school_id=$1 and student_id=$2 and subject_id=$3", [F.school, F.bob, F.subject]);
    const a = (await card(U.owner, F.school, F.alice)).rows[0].r;
    const b = (await card(U.owner, F.school, F.bob)).rows[0].r;
    assert.equal(a.overall.rank, 1);
    assert.equal(b.overall.rank, 1);
    assert.equal(a.overall.cohort_size, 2);
    assert.equal(a.subjects[0].position_in_subject, 1);
    assert.equal(b.subjects[0].position_in_subject, 1);
    await c.query("update public.student_enrollments set class_id=$1 where school_id=$2 and student_id=$3", [F.classB, F.school, F.bob]);
    await c.query("update public.exam_results set marks=48 where school_id=$1 and student_id=$2 and subject_id=$3", [F.school, F.bob, F.subject]);
  });

  test("a draft exam contributes nothing to a report card", async () => {
    const draft = (await c.query(
      `insert into public.exams(school_id,academic_year_id,term_id,name,kind,held_on,max_marks,status,created_by)
       values($1,$2,$3,'Draft','exam','2026-07-01',100,'draft',$4) returning id`,
      [F.school, F.year, F.term, U.owner])).rows[0].id;
    await c.query("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values($1,$2,$3,$4,10,true,$5)",
      [F.school, draft, F.alice, F.subject, U.teacher]);
    const r = (await card(U.owner, F.school, F.alice)).rows[0].r;
    assert.equal(r.subjects.length, 1);
    assert.equal(r.subjects[0].marks, 72, "unpublished marks must never reach a parent's card");
  });
});

describe("FI-02 parent scope", () => {
  test("a parent reads their own child", async () => {
    const r = (await card(U.parent, F.school, F.bob)).rows[0].r;
    assert.equal(r.student.id, F.bob);
    assert.equal(r.subjects[0].marks, 48);
  });

  test("a parent cannot read another family's child by changing the id in the URL", async () => {
    // This is the brief's tampering case, aimed at the same function the page calls.
    const e = await refusal(U.parent, "select public.report_card($1,$2,$3) r", [F.school, F.alice, null]);
    assert.ok(e, "the parent was allowed to read a child who is not theirs");
    assert.equal(e.code, "42501");
  });

  test("a parent cannot reach the teacher door to bypass the guardian check", async () => {
    const e = await refusal(U.parent, "select public.report_card_for_teacher($1,$2,$3) r", [F.school, F.alice, null]);
    assert.ok(e);
    assert.equal(e.code, "42501");
  });

  test("a parent of one school cannot read a pupil of another school", async () => {
    const e = await refusal(U.parent, "select public.report_card($1,$2,$3) r", [F.otherSchool, F.otherStudent, null]);
    assert.ok(e, "cross-tenant read was allowed");
    assert.equal(e.code, "42501");
  });
});

describe("FI-02 teacher scope", () => {
  test("a teacher reads a pupil in a class they are assigned to", async () => {
    const r = (await teacherCard(U.teacher, F.school, F.alice)).rows[0].r;
    assert.equal(r.student.id, F.alice);
    assert.equal(r.overall.percentage, 72);
  });

  test("a teacher cannot read a pupil in a class they are not assigned to", async () => {
    // The teacher holds results.view, which is precisely why the school-wide door must refuse them.
    const e = await refusal(U.teacher, "select public.report_card($1,$2,$3) r", [F.school, F.bob, null]);
    assert.ok(e, "a teacher read a pupil outside their classes");
    assert.equal(e.code, "42501");
    const e2 = await refusal(U.teacher, "select public.report_card_for_teacher($1,$2,$3) r", [F.school, F.bob, null]);
    assert.ok(e2);
    assert.equal(e2.code, "42501");
  });

  test("a teacher cannot read a pupil of another school", async () => {
    const e = await refusal(U.teacher, "select public.report_card_for_teacher($1,$2,$3) r", [F.otherSchool, F.otherStudent, null]);
    assert.ok(e);
    assert.equal(e.code, "42501");
  });

  test("a suspended teacher loses the scope the assignment gave them", async () => {
    await c.query("update public.school_memberships set status='suspended' where id=$1", [F.teacherMembership]);
    const e = await refusal(U.teacher, "select public.report_card_for_teacher($1,$2,$3) r", [F.school, F.alice, null]);
    await c.query("update public.school_memberships set status='active' where id=$1", [F.teacherMembership]);
    assert.ok(e, "a suspended membership still returned a report card");
    assert.equal(e.code, "42501");
  });

  test("a teacher who is not a teacher of this school cannot use the teacher door", async () => {
    const e = await refusal(U.owner, "select public.report_card_for_teacher($1,$2,$3) r", [F.school, F.alice, null]);
    assert.ok(e, "a non-teacher used the teacher door");
    assert.equal(e.code, "42501");
  });
});

describe("FI-02 staff scope and the shared body", () => {
  test("the owner reads any pupil in their own school", async () => {
    assert.ok((await card(U.owner, F.school, F.alice)).rows[0].r);
    assert.ok((await card(U.owner, F.school, F.bob)).rows[0].r);
  });

  test("the owner cannot read a pupil of another school", async () => {
    const e = await refusal(U.owner, "select public.report_card($1,$2,$3) r", [F.otherSchool, F.otherStudent, null]);
    assert.ok(e);
    assert.equal(e.code, "42501");
  });

  test("an unrelated user reads nothing", async () => {
    const e = await refusal(U.stranger, "select public.report_card($1,$2,$3) r", [F.school, F.alice, null]);
    assert.ok(e);
    assert.equal(e.code, "42501");
  });

  test("the shared body is not callable by any application role", async () => {
    // Both doors call it; neither the app nor a tenant may. If this ever passes, the two policies
    // have been collapsed back into one and the teacher scope is gone.
    for (const user of [U.owner, U.teacher, U.parent]) {
      const e = await refusal(user, "select public.report_card_internal($1,$2,$3) r", [F.school, F.alice, null]);
      assert.ok(e, "report_card_internal was executable");
      assert.match(String(e.code), /42501/);
    }
    const anon = await c.query("select has_function_privilege('anon','public.report_card_internal(uuid,uuid,uuid)','execute') v");
    assert.equal(anon.rows[0].v, false);
  });

  test("a refusal leaves the transaction usable (no 25P02 on the follow-up read)", async () => {
    // The refusal is `raise exception`, which aborts the transaction. The DAL asks a second
    // question after a refusal — is this pupil visible to the caller at all — to choose 403 or 404,
    // and that question failed with 25P02 until a savepoint was added, turning a clean refusal into
    // a 500. This proves the same thing the DAL relies on.
    await c.query("savepoint probe");
    const refused = await c.query("select public.report_card($1,$2,$3) r", [F.school, F.alice, null])
      .then(() => null).catch((e) => e);
    assert.equal(refused?.code, "42501");
    await c.query("rollback to savepoint probe");
    const after = await c.query("select id from public.students where id = $1", [F.alice]);
    assert.equal(after.rowCount, 1, "the transaction was still aborted after the refusal");
  });

  test("a malformed pupil id is refused, not echoed into an error", async () => {
    const e = await refusal(U.owner, "select public.report_card($1,$2,$3) r", [F.school, "not-a-uuid", null]);
    assert.ok(e);
    assert.equal(e.code, "22P02");
  });
});
