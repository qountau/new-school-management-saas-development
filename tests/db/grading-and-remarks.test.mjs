/**
 * V2 — grading scales and teacher remarks, at the boundary.
 *
 * The brief asks for four proofs (headmaster may, teacher may not, teacher scoped to
 * their own pupils, parent cannot write). Each is asserted here against the REAL
 * database as the real roles, plus the cases a probe would try next: another tenant,
 * a suspended membership, a term that does not belong to the year, a pupil who was
 * never enrolled, and a remark attributed to a colleague.
 *
 * Every probe runs in its own savepoint, so a refused statement cannot poison the
 * fixture and a later assertion measures the boundary rather than the wreckage.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 20000 });
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = { platform: uid(), owner: uid(), head: uid(), teacher: uid(), teacherB: uid(), parent: uid(), outsider: uid() };
const F = {};

async function as(user, sql, params = []) {
  await c.query("savepoint v2");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint v2");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint v2");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

/** Assert a statement is refused with a specific SQLSTATE. Returns the error for messages. */
async function refused(user, sql, params = [], code = "42501") {
  try {
    await as(user, sql, params);
  } catch (e) {
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`statement was allowed but should have been refused: ${sql.slice(0, 80)}`);
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(U)) {
    await c.query("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@v2.test`]);
    // auth.users inserts usually create the profile through a trigger, so a plain insert
    // here is a no-op and the name stays empty (which then renders "Staff member").
    await c.query("insert into public.profiles(id,full_name) values($1,$2) on conflict (id) do update set full_name=excluded.full_name",
      [id, `V2 ${name}`]);
  }
  await c.query("insert into public.platform_admins(user_id) values($1)", [U.platform]);

  F.school = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Dodoma') id",
    [U.owner, `V2 school ${tag}`, `v2-${tag}`])).rows[0].id;
  F.otherSchool = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Mwanza') id",
    [U.outsider, `V2 other ${tag}`, `v2o-${tag}`])).rows[0].id;

  const roles = Object.fromEntries((await c.query("select key,id from public.roles where school_id=$1", [F.school])).rows.map((r) => [r.key, r.id]));
  F.roles = roles;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `head.${tag}@v2.test`, roles.headmaster]);
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `teacher.${tag}@v2.test`, roles.teacher]);
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `teacherB.${tag}@v2.test`, roles.teacher]);
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `parent.${tag}@v2.test`, roles.parent]);

  F.year = (await c.query(`insert into public.academic_years(school_id,name,starts_on,ends_on,is_current)
    values($1,'2026','2026-01-01','2026-12-31',true) returning id`, [F.school])).rows[0].id;
  F.term = (await c.query(`insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current)
    values($1,$2,'Term 1',1,'2026-01-01','2026-06-30',true) returning id`, [F.school, F.year])).rows[0].id;
  F.term2 = (await c.query(`insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current)
    values($1,$2,'Term 2',2,'2026-07-01','2026-12-31',false) returning id`, [F.school, F.year])).rows[0].id;
  // A second year with its own term, for the cross-period probe.
  F.yearB = (await c.query(`insert into public.academic_years(school_id,name,starts_on,ends_on,is_current)
    values($1,'2027','2027-01-01','2027-12-31',false) returning id`, [F.school])).rows[0].id;
  F.termB = (await c.query(`insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on)
    values($1,$2,'Term 1',1,'2027-01-01','2027-06-30') returning id`, [F.school, F.yearB])).rows[0].id;

  F.classA = (await c.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'A','primary',1) returning id", [F.school])).rows[0].id;
  F.classB = (await c.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'B','primary',2) returning id", [F.school])).rows[0].id;
  F.subject = (await c.query("insert into public.subjects(school_id,name,code) values($1,'Maths','M') returning id", [F.school])).rows[0].id;

  const pupil = async (first) => (await c.query(
    "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,$2,'Pupil','female','2016-01-01') returning id",
    [F.school, first])).rows[0].id;
  F.alice = await pupil("Alice");
  F.bob = await pupil("Bob");
  F.neverEnrolled = await pupil("Carol");

  await c.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)", [F.school, F.alice, F.year, F.classA]);
  await c.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)", [F.school, F.bob, F.year, F.classB]);

  // The teacher is assigned class A only; teacherB is assigned class B.
  const mem = async (user) => (await c.query("select id from public.school_memberships where school_id=$1 and user_id=$2", [F.school, user])).rows[0].id;
  F.teacherMem = await mem(U.teacher);
  await c.query(`insert into public.teacher_assignments(school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
    values($1,$2,$3,$4,$5,true)`, [F.school, F.year, F.teacherMem, F.classA, F.subject]);
  await c.query(`insert into public.teacher_assignments(school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
    values($1,$2,$3,$4,$5,false)`, [F.school, F.year, await mem(U.teacherB), F.classB, F.subject]);

  // The parent is the guardian of Alice only.
  F.guardian = (await c.query("insert into public.guardians(school_id,full_name,user_id) values($1,'Alice Parent',$2) returning id", [F.school, U.parent])).rows[0].id;
  await c.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship,active) values($1,$2,$3,'mother',true)", [F.school, F.alice, F.guardian]);

  // Published marks so the report card has something to grade.
  F.exam = (await c.query(`insert into public.exams(school_id,academic_year_id,term_id,name,kind,held_on,max_marks,status,created_by)
    values($1,$2,$3,'Mid','exam','2026-03-01',100,'published',$4) returning id`, [F.school, F.year, F.term, U.owner])).rows[0].id;
  for (const [student, marks] of [[F.alice, 88.5], [F.bob, 72]]) {
    await c.query("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values($1,$2,$3,$4,$5,true,$6)",
      [F.school, F.exam, student, F.subject, marks, U.teacher]);
  }
});

after(async () => {
  await c.query("rollback").catch(() => undefined);
  await c.end();
});

const addBand = (user, school, name, min, max) =>
  as(user, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,$2,$3,$4)", [school, name, min, max]);

const remarkRow = (student, extra = {}) => ({
  school: F.school, student, year: F.year, term: F.term,
  text: "A steady term.", by: U.teacher, ...extra,
});

const insertRemark = (user, r) => as(user,
  `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by,updated_by)
   values($1,$2,$3,$4,$5,$6,$6)`,
  [r.school, r.student, r.year, r.term, r.text, r.by]);

describe("V2 permissions exist on the roles the brief names", () => {
  test("the two keys are in the catalogue", async () => {
    const keys = (await c.query("select key from public.permissions where key in ('academics.manage_grading','results.manage_remarks') order by key")).rows.map((r) => r.key);
    assert.deepEqual(keys, ["academics.manage_grading", "results.manage_remarks"]);
  });

  test("grading is granted to owner, headmaster and school_admin only", async () => {
    const holders = (await c.query(`select r.key from public.role_permissions rp
      join public.roles r on r.id = rp.role_id join public.permissions p on p.id = rp.permission_id
      where r.school_id = $1 and p.key = 'academics.manage_grading' order by r.key`, [F.school])).rows.map((r) => r.key);
    assert.deepEqual(holders, ["headmaster", "school_admin", "school_owner"]);
  });

  test("remarks are granted to headmaster and teacher (and the owner, who holds everything)", async () => {
    const holders = (await c.query(`select r.key from public.role_permissions rp
      join public.roles r on r.id = rp.role_id join public.permissions p on p.id = rp.permission_id
      where r.school_id = $1 and p.key = 'results.manage_remarks' order by r.key`, [F.school])).rows.map((r) => r.key);
    assert.deepEqual(holders, ["headmaster", "school_owner", "teacher"]);
  });

  test("a teacher does NOT hold the grading permission", async () => {
    const v = (await as(U.teacher, "select public.has_permission($1,'academics.manage_grading') v", [F.school])).rows[0].v;
    assert.equal(v, false);
  });
});

describe("V2 grading scales: who may write", () => {
  test("a headmaster can create a scale", async () => {
    await addBand(U.head, F.school, "A", 80, 100);
    const n = (await c.query("select count(*)::int n from public.school_grading_scales where school_id=$1", [F.school])).rows[0].n;
    assert.equal(n, 1);
  });

  test("a teacher cannot create a scale (42501)", async () => {
    await refused(U.teacher, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'B',70,79)", [F.school]);
  });

  test("an academic officer cannot create a scale either — their remit is structure and results", async () => {
    // Not named in the brief, but it is the role most likely to assume it may: it manages
    // academics and approves results. It is deliberately excluded from the grade boundaries.
    const roles = F.roles;
    const officer = uid();
    await c.query("insert into auth.users(id,email) values($1,$2)", [officer, `officer.${tag}@v2.test`]);
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [F.school, `officer.${tag}@v2.test`, roles.academic_officer]);
    await refused(officer, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'O',70,79)", [F.school]);
  });

  test("a parent cannot create a scale", async () => {
    await refused(U.parent, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'P',70,79)", [F.school]);
  });

  test("a member of another school cannot create a scale here", async () => {
    await refused(U.outsider, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'X',1,2)", [F.school]);
  });
});

describe("V2 grading scales: overlap is impossible", () => {
  test("an overlapping band is refused by the database (23P01)", async () => {
    // A 80-100 is already present from the previous suite.
    await refused(U.head, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'Overlap',85,95)", [F.school], "23P01");
  });

  test("two bands may not share an endpoint", async () => {
    await refused(U.head, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'Touch',70,80)", [F.school], "23P01");
  });

  test("adjacent bands are accepted, and the lookup grades a decimal between them", async () => {
    await addBand(U.head, F.school, "B", 70, 79);
    await addBand(U.head, F.school, "C", 0, 69);
    // 79.5 is in no closed band but must still be graded — the measured bug.
    const g = async (pct) => (await c.query("select public.grade_for_percentage($1,$2) g", [F.school, pct])).rows[0].g;
    assert.equal(await g(79.5), "B");
    assert.equal(await g(79.9), "B");
    assert.equal(await g(80), "A");
    assert.equal(await g(100), "A");
    assert.equal(await g(0), "C");
  });

  test("a duplicate band name is refused by schema uniqueness", async () => {
    await refused(U.head, "insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage) values($1,'C',60,61)", [F.school], "23505");
  });

  test("a parent can READ the scale, because their child's card shows its letters", async () => {
    const n = (await as(U.parent, "select count(*)::int n from public.school_grading_scales where school_id=$1", [F.school])).rows[0].n;
    assert.equal(n, 3);
  });

  test("a member of another school can read none of it", async () => {
    const n = (await as(U.outsider, "select count(*)::int n from public.school_grading_scales where school_id=$1", [F.school])).rows[0].n;
    assert.equal(n, 0);
  });

  test("the audit log records the scale being written", async () => {
    const n = (await c.query("select count(*)::int n from public.audit_logs where school_id=$1 and entity_type='school_grading_scales'", [F.school])).rows[0].n;
    assert.ok(n >= 3, `expected the three band inserts to be audited, saw ${n}`);
  });
});

describe("V2 remarks: a teacher writes only for their own pupils", () => {
  test("a teacher can write a remark for a pupil in their class", async () => {
    await insertRemark(U.teacher, remarkRow(F.alice));
    const r = (await c.query("select remark, created_by from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows[0];
    assert.equal(r.remark, "A steady term.");
    assert.equal(r.created_by, U.teacher);
  });

  test("a teacher CANNOT write a remark for a pupil in another class (42501)", async () => {
    // Bob is in class B; the teacher is assigned class A. This is the CRITICAL case in the brief.
    await refused(U.teacher, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Not my pupil',$5)`, [F.school, F.bob, F.year, F.term, U.teacher]);
  });

  test("the other teacher's claim is real, so the next test measures the boundary", async () => {
    const teaching = (await as(U.teacherB, "select public.teaches_student($1,$2) v", [F.school, F.bob])).rows[0].v;
    assert.equal(teaching, true, "teacherB is assigned class B, where Bob is enrolled");
    const perm = (await as(U.teacherB, "select public.has_permission($1,'results.manage_remarks') v", [F.school])).rows[0].v;
    assert.equal(perm, true, "teacherB holds results.manage_remarks");
    const roles = (await as(U.teacherB, "select public.my_role_keys($1) r", [F.school])).rows[0].r;
    assert.deepEqual(roles, ["teacher"], `teacherB's roles: ${roles}`);
  });

  test("the same permission and the same predicate still refuse the wrong class", async () => {
    // Both teachers hold results.manage_remarks; only their class assignment differs.
    // This is the pair that proves the boundary is the class and not the role.
    for (const t of [U.teacher, U.teacherB]) {
      const perm = (await as(t, "select public.has_permission($1,'results.manage_remarks') v", [F.school])).rows[0].v;
      assert.equal(perm, true);
    }
    const err = await refused(U.teacherB, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Not mine either',$5)`, [F.school, F.alice, F.year, F.term, U.teacherB]);
    assert.match(err.message, /row-level security/);
  });

  test("a teacher cannot write a remark for a pupil who was never enrolled", async () => {
    // Two independent guards cover this, and the period trigger fires first: the pupil was
    // not enrolled in the year at all (23514). Either refusal is acceptable; what must not
    // happen is a row.
    try {
      await insertRemark(U.teacher, { ...remarkRow(F.neverEnrolled), text: "Ghost" });
      assert.fail("a remark was written for a pupil who was never enrolled");
    } catch (e) {
      assert.ok(["23514", "42501"].includes(e.code), `unexpected ${e.code}: ${e.message}`);
    }
    assert.equal((await c.query("select 1 from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.neverEnrolled])).rows.length, 0);
  });

  test("a headmaster can write for any pupil in the school", async () => {
    // The teacher's row already exists, so the headmaster's save takes the UPDATE path.
    // It must name the pupil and term: a real save always does, and an unscoped UPDATE is
    // exactly what the new guard trigger exists to make impossible for a non-writer.
    await as(U.head, `update public.student_report_remarks set remark='Overall a good term.', updated_by=$5
      where school_id=$1 and student_id=$2 and academic_year_id=$3 and term_id=$4`,
      [F.school, F.alice, F.year, F.term, U.head]);
    // One row per pupil/term: the headmaster's save replaces the teacher's rather than adding.
    const rows = (await c.query("select remark, created_by, updated_by from public.student_report_remarks where school_id=$1 and student_id=$2 and term_id=$3", [F.school, F.alice, F.term])).rows;
    assert.equal(rows.length, 1, "one remark per pupil and term, whatever the author");
    assert.equal(rows[0].remark, "Overall a good term.");
    // The headmaster's save is an edit of the teacher's row. created_by must stay the
    // teacher's — the sentence was first written by them — and the audit columns tell
    // the rest of the story.
    assert.equal(rows[0].created_by, U.teacher, "the original author is preserved on edit");
    assert.equal(rows[0].updated_by, U.head, "and the editor is recorded");
  });

  test("a teacher cannot attribute a remark to a colleague", async () => {
    // MEASURED: the first version of this test planted the row on Bob, whom the teacher does
    // NOT teach, so the class predicate refused it and `created_by = auth.uid()` was never
    // exercised — the sabotage harness dropped that clause and this test still passed.
    // The attribution arm is only testable where the row is otherwise legitimate: the
    // teacher IS entitled to this pupil, and the only thing wrong is whose name is on it.
    await refused(U.teacher, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Planted',$5)`, [F.school, F.alice, F.year, F.term, U.head]);

    // An UPDATE cannot move the signature either: rewriting the existing row so it reads as
    // the headmaster's is the same forgery one step later. (An upsert would raise 23505
    // here — the DO UPDATE arm is itself gated by the same with-check — which is why the
    // test states the UPDATE directly rather than going through the save path.)
    // The UPDATE policy only pins the permission and the pupil, so without the author
    // trigger this statement rewrote the signature. MEASURED: it was allowed before the
    // trigger, and the report card printed the headmaster's name over the teacher's words.
    await refused(U.teacher, "update public.student_report_remarks set updated_by = $3 where school_id = $1 and student_id = $2",
      [F.school, F.alice, U.head]);
    // The original author cannot be reassigned either — MEASURED: this UPDATE was ALLOWED
    // before the author trigger existed, and the report card then showed the headmaster as
    // the person who first wrote the sentence. It is asserted with a populated column,
    // because setting a uuid column to NULL is not an UPDATE the policy has to refuse.
    const stored = (await c.query("select created_by, updated_by, remark from public.student_report_remarks where student_id=$1", [F.alice])).rows[0];
    await refused(U.teacher, "update public.student_report_remarks set created_by = $3, updated_by = $3 where school_id = $1 and student_id = $2",
      [F.school, F.alice, U.head]);
    const after = (await c.query("select created_by, updated_by, remark from public.student_report_remarks where student_id=$1", [F.alice])).rows[0];
    assert.deepEqual(after, stored, "a refused forgery must leave the row byte-identical");
  });

  test("a remark cannot be filed against a term that belongs to another year", async () => {
    // RLS passes for the headmaster; the period trigger must refuse the mismatched pair.
    await refused(U.head, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Wrong period',$5)`, [F.school, F.alice, F.year, F.termB, U.head], "23514");
  });

  test("a remark cannot be filed for a year the pupil was not enrolled in", async () => {
    await refused(U.head, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Next year',$5)`, [F.school, F.alice, F.yearB, F.termB, U.head], "23514");
  });

  test("a duplicated remark for the same pupil and term is a conflict, not a second row", async () => {
    await refused(U.head, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Again',$5)`, [F.school, F.alice, F.year, F.term, U.head], "23505");
  });
});

describe("V2 remarks: parents and outsiders are excluded", () => {
  test("a parent cannot write a remark for their own child (42501)", async () => {
    // The brief's RLS case. A parent reads the remark on the card; they never author it.
    await refused(U.parent, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'I disagree',$5)`, [F.school, F.alice, F.year, F.term, U.parent]);
  });

  test("a parent cannot update a remark someone else wrote", async () => {
    // Postgres filters an UPDATE by the policy's USING clause, so a non-writer's statement
    // reports success and touches no row. Asserting "an exception" here would be asserting
    // something false; asserting the text is unchanged is the property that matters, and
    // the guard trigger that once tried to raise was measured not to fire at all.
    const before = (await c.query("select remark, updated_by from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows[0];
    await as(U.parent, "update public.student_report_remarks set remark='edited', updated_by=$3 where school_id=$1 and student_id=$2", [F.school, F.alice, U.parent]);
    const after = (await c.query("select remark, updated_by from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows[0];
    assert.deepEqual(after, before, "a parent's UPDATE must leave every column untouched");
  });

  test("a parent cannot insert a remark at all — the policy refuses the row it would create", async () => {
    // An INSERT is the case that DOES fail loudly: there is no USING clause to filter on,
    // so the WITH CHECK is evaluated and the row is rejected (42501).
    await refused(U.parent, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'sneaking in',$5)`, [F.school, F.bob, F.year, F.term, U.parent]);
  });

  test("a parent can read their own child's remark", async () => {
    const rows = (await as(U.parent, "select remark from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows;
    assert.deepEqual(rows.map((r) => r.remark), ["Overall a good term."]);
  });

  test("a parent cannot read another family's child's remark", async () => {
    const rows = (await as(U.parent, "select remark from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.bob])).rows;
    assert.deepEqual(rows, []);
  });

  test("a teacher can read a remark only for pupils they teach", async () => {
    assert.equal((await as(U.teacher, "select 1 from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows.length, 1);
    assert.equal((await as(U.teacher, "select 1 from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.bob])).rows.length, 0);
  });

  test("a member of another school reads and writes nothing", async () => {
    assert.equal((await as(U.outsider, "select 1 from public.student_report_remarks where school_id=$1", [F.school])).rows.length, 0);
    await refused(U.outsider, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by)
      values($1,$2,$3,$4,'Intruder',$5)`, [F.school, F.alice, F.year, F.term, U.outsider]);
  });

  test("no role may delete a remark — a signed statement is corrected, not erased", async () => {
    // The DELETE grant is withheld entirely and there is no delete policy, so the attempt
    // fails at the privilege check rather than matching zero rows and reporting success.
    await refused(U.head, "delete from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice]);
    await refused(U.owner, "delete from public.student_report_remarks where school_id=$1", [F.school]);
    assert.equal((await c.query("select 1 from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows.length, 1);
  });

  test("a suspended teacher loses the ability to write", async () => {
    await c.query("update public.school_memberships set status='suspended' where id=$1", [F.teacherMem]);
    const before = (await c.query("select remark from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows[0].remark;
    await as(U.teacher, "update public.student_report_remarks set remark='while suspended' where school_id=$1 and student_id=$2", [F.school, F.alice]);
    const middle = (await c.query("select remark from public.student_report_remarks where school_id=$1 and student_id=$2", [F.school, F.alice])).rows[0].remark;
    assert.equal(middle, before, "a suspended teacher's UPDATE changes nothing");

    // And the predicate itself flips, so the form is not offered either.
    const can = (await as(U.teacher, "select public.teaches_student($1,$2) v", [F.school, F.alice])).rows[0].v;
    assert.equal(can, false, "teaches_student() must be false while the membership is suspended");

    await c.query("update public.school_memberships set status='active' where id=$1", [F.teacherMem]);
    const after = (await as(U.teacher, "select public.teaches_student($1,$2) v", [F.school, F.alice])).rows[0].v;
    assert.equal(after, true, "and true again once reactivated");
  });
});

describe("V2 the owner keeps every permission, and remarks block a purge", () => {
  test("a school provisioned now gives its owner every permission in the catalogue", async () => {
    // MEASURED DEFECT: create_default_roles() INNER JOINed default_role_grants(), which
    // filtered permissions BEFORE the owner arm was evaluated, so the owner silently lost
    // every permission no staff template grants (roles.manage,
    // finance.void_approved_expense). Eight tests failed with "row-level security policy
    // for table roles" — an owner who cannot create a role.
    const newOwner = uid();
    await c.query("insert into auth.users(id,email) values($1,$2)", [newOwner, `freshowner.${tag}@v2.test`]);
    const school = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Iringa') id",
      [newOwner, `V2 owned ${tag}`, `v2own-${tag}`])).rows[0].id;
    // MEASURED: asserting only on the permission COUNT let a sabotage pass — when the
    // provisioner failed outright, my_permissions() returned an empty array (0), a null card,
    // and an assertion error that had nothing to do with the defect under test. So the
    // provisioning itself is asserted first, then the grants.
    const roleKeys = (await as(newOwner, "select public.my_role_keys($1) r", [school])).rows[0].r;
    assert.deepEqual(roleKeys, ["school_owner"], `a new school's owner should hold school_owner; got ${JSON.stringify(roleKeys)}`);
    const total = (await c.query("select count(*)::int n from public.permissions")).rows[0].n;
    const held = (await as(newOwner, "select cardinality(public.my_permissions($1)) n", [school])).rows[0].n;
    assert.equal(held, total, `the owner of a new school holds ${held} of ${total} permissions`);
    // The two the regression dropped, asserted by name so a future filter says which one broke.
    for (const key of ["roles.manage", "finance.void_approved_expense"]) {
      assert.equal((await as(newOwner, "select public.has_permission($1,$2) v", [school, key])).rows[0].v, true, key);
    }
  });

  test("owners of schools created before this migration were repaired, not left behind", async () => {
    const missing = (await c.query(`
      select count(*)::int n from public.roles ro
       where ro.key = 'school_owner'
         and exists (select 1 from public.permissions p
                      where not exists (select 1 from public.role_permissions rp
                                         where rp.role_id = ro.id and rp.permission_id = p.id))`)).rows[0].n;
    assert.equal(missing, 0, `${missing} school_owner roles are still missing a permission`);
  });

  test("a remark stops the retention purge from deleting the pupil", async () => {
    // The purge deletes an archived pupil who has no references, and every child row counts
    // as one. A teacher's remark about a child must count too — otherwise a term's worth of
    // staff statements disappears with the pupil and the purge reports nothing lost.
    const purgeStudent = (await c.query(
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth,status,updated_at) values($1,'Purge','Candidate','male','2016-01-01','archived',now() - interval '400 days') returning id",
      [F.school])).rows[0].id;
    // A remark is only valid for a pupil enrolled in that year, so the candidate needs an
    // enrolment — which is itself a reference. Archive it is not enough: the purge's
    // reference list counts enrolments too, so this pupil is held by the enrolment and the
    // assertion below is about the remark. To measure the remark alone, the enrolment is
    // removed first and the remark's own contribution is what the check reports.
    const referenced = async () =>
      (await c.query("select public.student_has_references($1,$2) v", [F.school, purgeStudent])).rows[0].v;

    // Enrol the candidate for the period the remark belongs to, write the remark, then
    // remove the enrolment: the remark must be the only reference left.
    await c.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)",
      [F.school, purgeStudent, F.year, F.classA]);
    await insertRemark(U.head, {
      school: F.school, student: purgeStudent, year: F.year, term: F.term,
      text: "Was a pleasure to teach.", by: U.head,
    });
    await c.query("delete from public.student_enrollments where school_id=$1 and student_id=$2", [F.school, purgeStudent]);
    assert.equal(await referenced(), true, "the remark now holds the record");
    // And the purge itself declines, rather than deleting the remark with the pupil.
    const purged = (await c.query("select public.purge_archived_students(365, false, 500) n")).rows[0].n;
    void purged;
    assert.equal((await c.query("select 1 from public.students where id=$1", [purgeStudent])).rows.length, 1,
      "the purge must leave a pupil who has a remark");
    assert.equal((await c.query("select 1 from public.student_report_remarks where student_id=$1", [purgeStudent])).rows.length, 1,
      "and the remark must survive");
  });
});

describe("V2 the report card carries grades and the remark", () => {
  const card = async (user, student, term = null) =>
    (await as(user, "select public.report_card($1,$2,$3) r", [F.school, student, term])).rows[0].r;

  test("each subject line carries the letter its percentage earns", async () => {
    const r = await card(U.owner, F.alice);
    assert.equal(r.subjects.length, 1);
    assert.equal(r.subjects[0].percentage, 88.5);
    assert.equal(r.subjects[0].grade, "A", "88.5% is an A on a scale whose A starts at 80");
  });

  test("the overall figure carries a grade and the period is named", async () => {
    const r = await card(U.owner, F.alice);
    assert.equal(r.overall.grade, "A");
    assert.equal(r.period.year, "2026");
    assert.equal(r.period.term, "Term 1");
  });

  test("the remark comes back with its text and its author's name", async () => {
    const r = await card(U.owner, F.alice);
    assert.equal(r.remark.text, "Overall a good term.");
    assert.equal(r.remark.author, "V2 head");
  });

  test("a card with no remark reports null rather than an empty string", async () => {
    const r = await card(U.owner, F.neverEnrolled);
    assert.equal(r.remark, null);
  });

  test("the grade scale and its bands are returned so the page can label the column", async () => {
    const r = await card(U.owner, F.alice);
    assert.equal(r.grade_scale.configured, true);
    assert.equal(r.grade_scale.bands.length, 3);
    assert.deepEqual(r.grade_scale.bands.map((b) => b.name), ["A", "B", "C"]);
  });

  test("a teacher reads grades and the remark through the teacher door", async () => {
    const r = (await as(U.teacher, "select public.report_card_for_teacher($1,$2,$3) r", [F.school, F.alice, null])).rows[0].r;
    assert.equal(r.subjects[0].grade, "A");
    assert.equal(r.remark.text, "Overall a good term.");
  });

  test("a teacher still cannot read the other class's card through either door", async () => {
    await refused(U.teacher, "select public.report_card($1,$2,null)", [F.school, F.bob]);
    await refused(U.teacher, "select public.report_card_for_teacher($1,$2,null)", [F.school, F.bob]);
  });

  test("a pupil in another school cannot be reached with your own school id", async () => {
    // MEASURED defect: can_read_report_card('<own school>','<foreign pupil>') was true, so
    // the card rendered empty instead of refusing. A probe could then use this page to test
    // which pupil ids exist elsewhere.
    await refused(U.owner, "select public.report_card($1,$2,null)", [F.school, "1e7ad239-6f23-4dfc-9d6f-75cf6ef6153f"]);
    const foreignOwner = uid();
    await c.query("insert into auth.users(id,email) values($1,$2)", [foreignOwner, `x.${tag}@v2.test`]);
    const other = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Mbeya') id",
      [foreignOwner, `V2 third ${tag}`, `v2t-${tag}`])).rows[0].id;
    void other;
  });

  test("a headmaster cannot open a card for a pupil of another school", async () => {
    // The two ids must name one pupil in one school. The other school's pupil is real, and
    // the headmaster is entitled to their own school — both halves pass, the pair does not.
    const otherOwner = uid();
    await c.query("insert into auth.users(id,email) values($1,$2)", [otherOwner, `oo.${tag}@v2.test`]);
    const other = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Songwe') id",
      [otherOwner, `V2 other school ${tag}`, `v2s-${tag}`])).rows[0].id;
    const otherPupil = (await c.query("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Theirs','Pupil','male','2016-01-01') returning id", [other])).rows[0].id;
    await refused(U.head, "select public.report_card($1,$2,null)", [F.school, otherPupil]);
    await refused(U.head, "select public.report_card_for_teacher($1,$2,null)", [F.school, otherPupil]);
    // And the honest case still works.
    const own = (await as(U.head, "select public.report_card($1,$2,null) r", [F.school, F.alice])).rows[0].r;
    assert.equal(own.student.name, "Alice Pupil");
  });

  test("a remark for one term does not leak into another term's card", async () => {
    const r = await card(U.owner, F.alice, F.term2);
    assert.equal(r.remark, null, "Term 2 has no remark of its own");
    assert.deepEqual(r.subjects, [], "and no marks either");
  });

  test("a parent sees the grade and the remark on their own child's card, and not on another's", async () => {
    const own = (await as(U.parent, "select public.report_card($1,$2,null) r", [F.school, F.alice])).rows[0].r;
    assert.equal(own.subjects[0].grade, "A");
    assert.equal(own.remark.text, "Overall a good term.");
    await refused(U.parent, "select public.report_card($1,$2,null)", [F.school, F.bob]);
  });

  test("a school with no scale returns grades as null and configured=false", async () => {
    const freshOwner = uid();
    await c.query("insert into auth.users(id,email) values($1,$2)", [freshOwner, `fresh.${tag}@v2.test`]);
    const fresh = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Arusha') id",
      [freshOwner, `V2 empty ${tag}`, `v2e-${tag}`])).rows[0].id;
    const fy = (await c.query("insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'2026','2026-01-01','2026-12-31',true) returning id", [fresh])).rows[0].id;
    const fc = (await c.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'One','primary',1) returning id", [fresh])).rows[0].id;
    const fs = (await c.query("insert into public.subjects(school_id,name,code) values($1,'Reading','RD') returning id", [fresh])).rows[0].id;
    const fp = (await c.query("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'No','Scale','male','2016-01-01') returning id", [fresh])).rows[0].id;
    await c.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)", [fresh, fp, fy, fc]);
    const fe = (await c.query(`insert into public.exams(school_id,academic_year_id,name,kind,held_on,max_marks,status,created_by)
      values($1,$2,'Mock','exam','2026-03-01',100,'published',$3) returning id`, [fresh, fy, freshOwner])).rows[0].id;
    await c.query("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values($1,$2,$3,$4,55,true,$5)", [fresh, fe, fp, fs, freshOwner]);

    const r = (await as(freshOwner, "select public.report_card($1,$2,null) r", [fresh, fp])).rows[0].r;
    assert.equal(r.grade_scale.configured, false, "no scale on a new school");
    assert.deepEqual(r.grade_scale.bands, []);
    assert.equal(r.subjects.length, 1);
    assert.equal(r.subjects[0].percentage, 55, "the percentage is still there");
    assert.equal(r.subjects[0].grade, null, "and the letter is honestly absent");
    assert.equal(r.overall.grade, null);
  });
});
