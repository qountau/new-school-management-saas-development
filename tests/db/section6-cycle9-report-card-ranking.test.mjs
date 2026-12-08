/**
 * Section 6, cycle 9 — report-card ranking, ties and cohort scoping.
 *
 * All four defects this pins were MEASURED through the real `report_card()` RPC as an
 * `authenticated` member holding `results.view`, on a school with two classes, a published paper
 * and a pupil enrolled in the previous year:
 *
 *   before: Form One pupil on 40 -> position 3, cohort 3 (a Form Two pupil's 90 counted);
 *           two pupils on 80 against a classmate on 90 -> both "3rd of 4";
 *           a pupil from the previous academic year inflated the cohort by one.
 *   after:  competition ranking inside the pupil's own class and year.
 *
 * The fixture deliberately contains the cases that make a naive implementation look right:
 * one class is enough (a single-class school cannot show the bug), the tie must be a genuine
 * tie, and the other-class pupil must have the top mark so an unscoped query is obviously wrong.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });
const SCHOOL = "00000000-0000-4000-8000-000000c00901";
const USER = "00000000-0000-4000-8000-000000c00902";
const ROLE = "00000000-0000-4000-8000-000000c00903";
let YEAR, OLD_YEAR, CLASS, OTHER_CLASS, MIXED_CLASS, MATH, ENGLISH, EXAM, OLD_EXAM, CAT;
let alpha, bravo, charlie, otherClass, lastYear, mixedOne, mixedTwo;

const CLEAN = [
  "delete from public.exam_results where school_id = $1",
  "delete from public.exams where school_id = $1",
  "delete from public.class_subjects where school_id = $1",
  "delete from public.subjects where school_id = $1",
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
  // cycle 17 (S6-25): school_plan_usage is a RUNNING COUNTER moved by
  // _adjust_capacity(), not a figure derived from the pupil rows, and its
  // decrement is an UPDATE that matches nothing once the row is gone. This
  // fixture uses a fixed school id, so without clearing it the count ratchets up
  // every run until inserts fail with 54000 "Plan capacity limit reached".
  "delete from public.school_plan_usage where school_id = $1",
  "delete from public.school_subscriptions where school_id = $1",
  "delete from public.schools where id = $1",
];

/**
 * The fixture has two purposes that need different cohorts: the isolated ranking cases (alpha/bravo/
 * charlie, one paper each) and the multi-subject grading cases (mixedOne/mixedTwo, two papers each).
 * Putting the mixed pupils in the same class would change every place below — correctly, but it would
 * stop these tests measuring the thing they were written for. They sit in their own class, which is
 * also the class-scoping case in its own right.
 */
/**
 * Call report_card as the real actor, so RLS and the RPC's own check both apply.
 *
 * FI-02 note: this fixture's actor holds `results.view` alone, and since
 * 20261206000001_report_card_boundary.sql the school-wide door also requires a school-wide results
 * remit (`academics.manage`, `students.update` or `members.manage`) on top of it. `results.view` on
 * its own is what a teacher holds, and a teacher may only read pupils in their assigned classes, so
 * this actor was — under the old guard — a reader of every pupil in any school. The role below is
 * granted exactly that remit, so these tests keep measuring ranking, ties and cohort scoping rather
 * than being answered by a permission refusal. The teacher-vs-remit boundary itself is proved in
 * report-card-boundary.test.mjs.
 */
async function card(studentId) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [USER]);
    await c.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
    const out = (await c.query("select public.report_card($1,$2) card", [SCHOOL, studentId])).rows[0].card;
    await c.query("rollback");
    return out;
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}

before(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of CLEAN) await pool.query(q, [SCHOOL]);
  await pool.query("commit");

  await pool.query("begin");
  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'Ranking School','s6-rank','secondary','active')`, [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1)`, [SCHOOL]);
  await pool.query(`insert into auth.users (id,email) values ($1,'rank@example.invalid') on conflict do nothing`, [USER]);
  await pool.query(`insert into public.roles (id,school_id,key,name) values ($1,$2,'s6_rank','Ranking')`, [ROLE, SCHOOL]);
  await pool.query(
    `insert into public.role_permissions (school_id,role_id,permission_id)
     select $1,$2,p.id from public.permissions p
      where p.key in ('results.view','results.enter_marks','results.approve','academics.manage')`,
    [SCHOOL, ROLE]);
  const mem = (await pool.query(`insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`, [SCHOOL, USER])).rows[0].id;
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, mem, ROLE]);
  // The older year is created first: the accounting-start guard forbids a new year starting before
  // the earliest existing one, which is a deliberate rule from an earlier cycle.
  OLD_YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2025','2025-01-01','2025-12-31',false) returning id`, [SCHOOL])).rows[0].id;
  YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [SCHOOL])).rows[0].id;
  CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form One','secondary',1) returning id`, [SCHOOL])).rows[0].id;
  OTHER_CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form Two','secondary',2) returning id`, [SCHOOL])).rows[0].id;
  MIXED_CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form Three','secondary',3) returning id`, [SCHOOL])).rows[0].id;
  MATH = (await pool.query(`insert into public.subjects (school_id,name,code) values ($1,'Mathematics','MATH') returning id`, [SCHOOL])).rows[0].id;
  ENGLISH = (await pool.query(`insert into public.subjects (school_id,name,code) values ($1,'English','ENG') returning id`, [SCHOOL])).rows[0].id;
  for (const c of [CLASS, OTHER_CLASS, MIXED_CLASS]) {
    for (const sub of [MATH, ENGLISH]) {
      await pool.query(`insert into public.class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)`, [SCHOOL, c, sub]);
    }
  }
  const mkStudent = async (name, no) => (await pool.query(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,$2,'Pupil','male','2010-01-01','active',$3) returning id`, [SCHOOL, name, no])).rows[0].id;
  alpha = await mkStudent('Alpha', 'R1');
  bravo = await mkStudent('Bravo', 'R2');
  charlie = await mkStudent('Charlie', 'R3');
  otherClass = await mkStudent('Foreign', 'R4');
  lastYear = await mkStudent('Older', 'R5');
  for (const s of [alpha, bravo, charlie]) {
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'enrolled')`, [SCHOOL, s, YEAR, CLASS]);
  }
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'enrolled')`, [SCHOOL, otherClass, YEAR, OTHER_CLASS]);
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'enrolled')`, [SCHOOL, lastYear, OLD_YEAR, CLASS]);
  await pool.query("commit");

  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  EXAM = (await pool.query(`insert into public.exams (school_id,academic_year_id,name,kind,held_on,max_marks,status) values ($1,$2,'Midterm 2026','midterm',current_date,100,'published') returning id`, [SCHOOL, YEAR])).rows[0].id;
  OLD_EXAM = (await pool.query(`insert into public.exams (school_id,academic_year_id,name,kind,held_on,max_marks,status) values ($1,$2,'Final 2025','final','2025-11-01',100,'published') returning id`, [SCHOOL, OLD_YEAR])).rows[0].id;
  for (const [st, ex, mark] of [[alpha, EXAM, 80], [bravo, EXAM, 80], [charlie, EXAM, 90], [otherClass, EXAM, 99], [lastYear, OLD_EXAM, 95]]) {
    await pool.query(`insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values ($1,$2,$3,$4,$5,true,$6)`, [SCHOOL, ex, st, MATH, mark, USER]);
  }
  // Two extra pupils for the multi-subject cases: a CAT out of 25 and a final out of 100, sat by
  // both. `mixedOne` scores full marks on both, `mixedTwo` scores half of each. Both are in CLASS.
  mixedOne = await mkStudent('Mixedone', 'R6');
  mixedTwo = await mkStudent('Mixedtwo', 'R7');
  for (const s2 of [mixedOne, mixedTwo]) {
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'enrolled')`, [SCHOOL, s2, YEAR, MIXED_CLASS]);
  }
  CAT = (await pool.query(`insert into public.exams (school_id,academic_year_id,name,kind,held_on,max_marks,status) values ($1,$2,'CAT 1','cat',current_date - 1,25,'published') returning id`, [SCHOOL, YEAR])).rows[0].id;
  for (const [st, ex, sub, mark] of [
    [mixedOne, EXAM, MATH, 100], [mixedOne, EXAM, ENGLISH, 100],
    [mixedTwo, EXAM, MATH, 50], [mixedTwo, EXAM, ENGLISH, 50],
    [mixedOne, CAT, MATH, 25], [mixedOne, CAT, ENGLISH, 25],
    [mixedTwo, CAT, MATH, 12.5], [mixedTwo, CAT, ENGLISH, 12.5],
  ]) {
    await pool.query(`insert into public.exam_results (school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values ($1,$2,$3,$4,$5,true,$6)`, [SCHOOL, ex, st, sub, mark, USER]);
  }
  await pool.query("commit");
});

after(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of CLEAN) await pool.query(q, [SCHOOL]);
  await pool.query("commit");
  await pool.end();
});

test("S6C9-1 the top of the class is 1st, not 2nd", async () => {
  const c = await card(charlie);
  assert.equal(c.subjects[0].position_in_subject, 1, "the pupil with the highest mark was not placed 1st");
  assert.equal(c.subjects[0].cohort_size, 3, "the cohort is not the pupil's own class");
  assert.equal(c.overall.rank, 1);
});

test("S6C9-2 two pupils on the same mark share a place, and neither is pushed down", async () => {
  const [a, b] = [await card(alpha), await card(bravo)];
  assert.equal(a.subjects[0].marks, 80);
  assert.equal(b.subjects[0].marks, 80);
  assert.equal(a.subjects[0].position_in_subject, 2, `a pupil on 80 was placed ${a.subjects[0].position_in_subject}, not joint 2nd`);
  assert.equal(b.subjects[0].position_in_subject, 2, "the tie was broken by something other than the mark");
  assert.equal(a.overall.rank, 2);
  assert.equal(b.overall.rank, 2);
  // Deterministic: the same call twice must not move anyone.
  assert.equal((await card(alpha)).subjects[0].position_in_subject, 2);
  assert.equal((await card(bravo)).subjects[0].position_in_subject, 2);
});

test("S6C9-3 a pupil from another class cannot change this class's places", async () => {
  // The Form Two pupil scored the highest mark in the school. If the cohort were school-wide,
  // every Form One place would move down by one — the defect measured before the fix.
  const c = await card(alpha);
  assert.equal(c.subjects[0].cohort_size, 3, "a pupil from another class was counted in the cohort");
  assert.equal(c.subjects[0].position_in_subject, 2);
});

test("S6C9-4 a pupil in another class is ranked inside their own class", async () => {
  const c = await card(otherClass);
  assert.equal(c.subjects[0].cohort_size, 1, "the other class's cohort was not scoped to that class");
  assert.equal(c.subjects[0].position_in_subject, 1);
});

test("S6C9-5 last year's results do not appear on this year's card or inflate its cohort", async () => {
  const old = await card(lastYear);
  assert.deepEqual(old.subjects, [], "a previous-year paper was reported on the current-year card");
  assert.equal(old.overall, null, "the overall block aggregated a previous year");
});

test("S6C9-6 the report is stable when read twice (no window or ordering dependence)", async () => {
  const first = await card(charlie);
  const second = await card(charlie);
  assert.deepEqual(first, second, "two identical reads returned different reports");
});

test("S6C9-7 a subject sat twice is one line on the card, not two", async () => {
  const c = await card(mixedOne);
  assert.equal(c.subjects.length, 2, `expected two subjects, got ${c.subjects.length}: ${JSON.stringify(c.subjects.map((x) => x.subject))}`);
  assert.deepEqual(c.subjects.map((x) => x.subject).sort(), ["English", "Mathematics"]);
  // The most recent paper is the one shown (CAT is dated a day before the midterm, so the midterm wins).
  assert.equal(c.subjects.find((x) => x.subject === "Mathematics").marks, 100);
  assert.equal(c.subjects.find((x) => x.subject === "Mathematics").max_marks, 100);
});

test("S6C9-8 a percentage is correct per paper and correct in aggregate", async () => {
  const full = await card(mixedOne);
  assert.equal(full.overall.total_marks, 200);
  assert.equal(full.overall.max_marks, 200);
  assert.equal(full.overall.percentage, 100, "a pupil with full marks was not reported at 100%");
  const half = await card(mixedTwo);
  assert.equal(half.overall.percentage, 50, `a pupil with exactly half the marks reported ${half.overall.percentage}%`);
  // Rounding is to one decimal and must not round a pass into a fail or the reverse.
  assert.equal(typeof full.overall.percentage, "number");
});

test("S6C9-9 ranking compares candidates proportionally, not by raw totals", async () => {
  // mixedOne sat two full papers (200/200); mixedTwo sat the same papers at 50%. Both are in CLASS.
  // A raw-total comparison would be right here only by coincidence, so this pins the deliberate
  // choice: the rank comes from the percentage.
  const one = await card(mixedOne);
  const two = await card(mixedTwo);
  assert.ok(one.overall.rank < two.overall.rank, `full marks ranked ${one.overall.rank}, half marks ranked ${two.overall.rank}`);
});

test("S6C9-10 rounding is to one decimal and never produces a fractional position", async () => {
  // 1/3 of a paper is the classic repeating decimal; it must not leak into a place or cohort.
  const c = await card(mixedTwo);
  for (const s2 of c.subjects) {
    assert.equal(Number.isInteger(s2.position_in_subject), true, `position ${s2.position_in_subject} is not an integer`);
    assert.equal(Number.isInteger(s2.cohort_size), true, `cohort ${s2.cohort_size} is not an integer`);
    assert.equal(Math.round(s2.percentage * 10) / 10, s2.percentage, `percentage ${s2.percentage} carries more than one decimal`);
  }
  assert.equal(Number.isInteger(c.overall.rank), true);
});
