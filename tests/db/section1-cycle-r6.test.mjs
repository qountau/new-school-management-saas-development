// Cycle R6 adversarial regressions — the examination integrity set.
//
// Every test below reproduced a real defect against the pre-fix schema. The
// pre-fix behaviour is quoted above each test so the file documents the bug and
// proves the fix in one place.
//
// Root cause: `exam_results` is INSERT-granted to `authenticated`, and its two
// RLS policies only ever checked "may enter marks" + "it is me". The domain
// rules that `enter_exam_marks()` enforces (exam must be a draft, marks must be
// within max_marks, subject must be taught in the student's class, corrections
// supersede rather than duplicate) lived *only* in that SECURITY DEFINER
// function. `exams` likewise granted UPDATE with no status guard, so the
// draft -> pending -> approved -> published state machine was advisory.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = Object.fromEntries(["platform", "owner", "marker", "approver", "parent"].map((k) => [k, uid()]));
let A, year, cls, subject, subject2, student, guardian;

async function as(role, user, sql, params = []) {
  await c.query("savepoint cycle_r6");
  try {
    await c.query(`set local role ${role}`);
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint cycle_r6");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint cycle_r6");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const root = (sql, params) => c.query(sql, params);

/** Insert an exam and return its id. `createdBy` is who owns draft entry. */
async function newExam(name, status = "draft", createdBy = U.marker) {
  return (await root(
    `insert into public.exams(school_id,academic_year_id,name,kind,held_on,max_marks,status,created_by)
     values($1,$2,$3,'midterm',current_date,100,$4,$5) returning id`,
    [A, year, name, status, createdBy])).rows[0].id;
}
const currentRows = async (exam) =>
  (await root("select subject_id, marks::text, is_current from public.exam_results where exam_id=$1 order by entered_at", [exam])).rows;

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(U)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@r6.test`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.owner, `Cycle R6 ${tag}`, `r6-${tag}`, "primary"])).rows[0].id;

  const roles = Object.fromEntries((await root("select key,id from public.roles where school_id=$1", [A])).rows.map((r) => [r.key, r.id]));
  // A marks clerk: may enter marks and read results, and explicitly NOT approve.
  const marker = (await auth(U.owner,
    "insert into public.roles(school_id,key,name,is_system) values($1,'marker','Marks clerk',false) returning id", [A])).rows[0].id;
  await auth(U.owner,
    `insert into public.role_permissions(school_id,role_id,permission_id)
     select $1,$2,id from public.permissions where key in ('results.enter_marks','results.view','students.view')`, [A, marker]);
  const approver = (await auth(U.owner,
    "insert into public.roles(school_id,key,name,is_system) values($1,'approver','Results approver',false) returning id", [A])).rows[0].id;
  await auth(U.owner,
    `insert into public.role_permissions(school_id,role_id,permission_id)
     select $1,$2,id from public.permissions where key in ('results.enter_marks','results.view','results.approve')`, [A, approver]);

  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `marker.${tag}@r6.test`, marker]);
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `approver.${tag}@r6.test`, approver]);
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `parent.${tag}@r6.test`, roles.parent]);

  year = (await auth(U.owner,
    "insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'Year 2026','2026-01-01','2026-12-31',true) returning id", [A])).rows[0].id;
  cls = (await auth(U.owner,
    "insert into public.classes(school_id,name,level_group,level_order) values($1,'R6-A','secondary',1) returning id", [A])).rows[0].id;
  subject = (await root("insert into public.subjects(school_id,code,name) values($1,'MTH','Mathematics') returning id", [A])).rows[0].id;
  subject2 = (await root("insert into public.subjects(school_id,code,name) values($1,'ENG','English') returning id", [A])).rows[0].id;
  await root("insert into public.class_subjects(school_id,class_id,subject_id) values($1,$2,$3)", [A, cls, subject]);
  student = (await auth(U.owner,
    `insert into public.students(school_id,admission_number,first_name,last_name,gender,date_of_birth)
     values($1,$2,'R6','Student','female','2013-05-05') returning id`, [A, `r6-${tag}`])).rows[0].id;
  await auth(U.owner,
    "insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,status) values($1,$2,$3,$4,'enrolled')",
    [A, student, year, cls]);
  guardian = (await auth(U.owner,
    "insert into public.guardians(school_id,full_name,phone,email,user_id) values($1,'R6 Parent','+255700000006',$2,$3) returning id",
    [A, `parent.${tag}@r6.test`, U.parent])).rows[0].id;
  await auth(U.owner,
    "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'mother')",
    [A, student, guardian]);
});
after(async () => { await c.query("rollback"); await c.end(); });

describe("R6-01 published exam rejects direct mark insertion", () => {
  // PRE-FIX: a clerk holding only results.enter_marks could POST straight at
  // /rest/v1/exam_results for a student/subject with no existing row and the
  // insert succeeded while the exam was 'published'. report_card() then counted
  // the injected mark (overall 179/200 -> 89.5%, subject position 1).
  test("direct insert after publish is rejected", async () => {
    const exam = await newExam(`R6 published ${tag}`, "draft");
    await auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 70]);
    await auth(U.marker, "select public.set_exam_status($1,$2,'pending')", [A, exam]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'approved')", [A, exam]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'published')", [A, exam]);

    // The RPC has always refused; the table must refuse too.
    await assert.rejects(
      auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 99]),
      (e) => e.code === "55006",
    );
    // A BEFORE trigger reports 55006, RLS would report 42501: both are refusals.
    const refused = (e) => ["42501", "55006"].includes(e.code);
    await assert.rejects(
      auth(U.marker,
        "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,99)",
        [A, exam, student, subject]),
      refused,
    );
    // A brand-new subject row was the cheapest attack (no unique-index conflict).
    await assert.rejects(
      auth(U.marker,
        "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,99)",
        [A, exam, student, subject2]),
      refused,
    );
    await assert.rejects(
      auth(U.marker,
        "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current) values($1,$2,$3,$4,99,false)",
        [A, exam, student, subject2]),
      refused,
      "a hidden is_current=false row must not be a smuggling channel either",
    );
    const rows = await currentRows(exam);
    assert.equal(rows.length, 1, "no extra mark rows exist");
    assert.equal(rows[0].marks, "70.00");
  });
});

describe("R6-02 exam status can only change through the state machine", () => {
  // PRE-FIX: `update public.exams set status='approved'` then 'published' by a
  // clerk holding results.enter_marks but NOT results.approve both succeeded
  // (1 row each). The clerk could also pull a published exam back to 'draft',
  // re-open entry and edit a published exam's name/max_marks.
  test("a clerk cannot approve or publish by direct UPDATE", async () => {
    const exam = await newExam(`R6 status ${tag}`, "draft");
    await auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 60]);
    await auth(U.marker, "select public.set_exam_status($1,$2,'pending')", [A, exam]);

    await assert.rejects(
      auth(U.marker, "update public.exams set status='approved' where school_id=$1 and id=$2", [A, exam]),
      (e) => e.code === "42501",
      "approval is results.approve's job",
    );
    await assert.rejects(
      auth(U.marker, "update public.exams set status='published' where school_id=$1 and id=$2", [A, exam]),
      (e) => e.code === "42501",
    );
    await assert.rejects(
      auth(U.marker, "update public.exams set status='draft' where school_id=$1 and id=$2", [A, exam]),
      (e) => e.code === "42501",
      "no rewinding out of pending either",
    );
    assert.equal((await root("select status from public.exams where id=$1", [exam])).rows[0].status, "pending");
  });

  test("the approve permission still drives the RPC transitions", async () => {
    const exam = await newExam(`R6 approve ${tag}`, "draft");
    await auth(U.approver, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 65]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'pending')", [A, exam]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'approved')", [A, exam]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'published')", [A, exam]);
    assert.equal((await root("select status from public.exams where id=$1", [exam])).rows[0].status, "published");
  });

  test("a published exam's metadata is frozen", async () => {
    const exam = await newExam(`R6 frozen ${tag}`, "draft");
    await auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 75]);
    await auth(U.marker, "select public.set_exam_status($1,$2,'pending')", [A, exam]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'approved')", [A, exam]);
    await auth(U.approver, "select public.set_exam_status($1,$2,'published')", [A, exam]);

    await assert.rejects(
      auth(U.approver, "update public.exams set name='Edited after publish', max_marks=10 where school_id=$1 and id=$2", [A, exam]),
      (e) => e.code === "42501",
    );
    await assert.rejects(
      auth(U.approver, "update public.exams set academic_year_id=academic_year_id where school_id=$1 and id=$2", [A, exam]),
      (e) => e.code === "42501",
      "even a no-op touch must be refused once published",
    );
    const row = (await root("select name, max_marks::text m from public.exams where id=$1", [exam])).rows[0];
    assert.equal(row.name, `R6 frozen ${tag}`);
    assert.equal(row.m, "100.00");
  });
});

describe("R6-03 marks are validated by the table, not only by the RPC", () => {
  // PRE-FIX: a direct insert of 999 marks against a 100-mark exam succeeded, so
  // report_card() and the position/rank queries were computed from impossible
  // marks. A subject not taught in the student's class was also accepted.
  test("marks above max_marks are rejected", async () => {
    const exam = await newExam(`R6 range ${tag}`, "draft");
    await assert.rejects(
      auth(U.marker,
        "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,999)",
        [A, exam, student, subject]),
      (e) => e.code === "22023",
    );
    await assert.rejects(
      auth(U.marker,
        "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,-1)",
        [A, exam, student, subject]),
      (e) => e.code === "22023",
    );
    // Sub-cent precision is coerced by numeric(6,2) *before* any trigger sees the
    // row, so it is rounded rather than rejected. The RPC refuses it; the table
    // rounds it. Recorded here so the difference is a decision, not a surprise.
    const rounded = (await auth(U.marker,
      "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,55.555) returning marks::text m",
      [A, exam, student, subject])).rows[0];
    assert.equal(rounded.m, "55.56");
  });

  test("a subject not taught in the student's class is rejected", async () => {
    const exam = await newExam(`R6 subject ${tag}`, "draft");
    await assert.rejects(
      auth(U.marker,
        "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,80)",
        [A, exam, student, subject2]),
      (e) => e.code === "22023",
    );
  });

  test("corrections supersede instead of duplicating a current row", async () => {
    const exam = await newExam(`R6 supersede ${tag}`, "draft");
    await auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 40]);
    // A direct second current row used to fail on the unique index (23505); the
    // fix should make the row supersede the old one exactly like the RPC, so
    // report_card() can never see two current rows for one subject.
    await auth(U.marker,
      "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks) values($1,$2,$3,$4,45)",
      [A, exam, student, subject]);
    const rows = await currentRows(exam);
    const current = rows.filter((r) => r.is_current);
    assert.equal(current.length, 1);
    assert.equal(current[0].marks, "45.00");
  });

  test("a marks clerk can read the exams they are entering marks for", async () => {
    // REGRESSION GUARD: the new INSERT policy reads `exams`, so the SELECT policy
    // must cover results.enter_marks on its own. Replacing migration 74's
    // school-scoped role-key test with the tenant-wide is_teacher() during this
    // cycle was caught by the tenant-boundary tests; this pins both halves.
    const exam = await newExam(`R6 visible ${tag}`, "draft");
    assert.equal((await auth(U.marker, "select id from public.exams where id=$1", [exam])).rowCount, 1);
    assert.equal((await auth(U.marker, "select id from public.exams where school_id=$1", [A])).rowCount > 0, true);
  });

  test("the legitimate clerk path still works end to end", async () => {
    const exam = await newExam(`R6 happy ${tag}`, "draft");
    await auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 83]);
    await auth(U.marker, "select public.enter_exam_marks($1,$2,$3,$4,$5)", [A, exam, student, subject, 87]);
    const current = (await currentRows(exam)).filter((r) => r.is_current);
    assert.equal(current.length, 1);
    assert.equal(current[0].marks, "87.00");
  });
});
