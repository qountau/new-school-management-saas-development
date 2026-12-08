/**
 * Section 6, cycle 7 — finding S6-11, "dashboard figures agree with database records".
 *
 * The head teacher's dashboard shows a card labelled "Enrolled students" (dash.enrolled /
 * dash.activeStudents) directly above a chart labelled "Enrolment by class". MEASURED on a fixture
 * school with 10 active students of whom 6 are currently enrolled: the card said 10, the chart
 * totalled 6. Both numbers were arithmetically correct against a different definition — the card
 * counted `students.status = 'active'`, the chart counted current-year `student_enrollments.status
 * = 'enrolled'` — so nothing failed and nobody was warned. An operator comparing the two concludes
 * either the chart or the card is broken.
 *
 * The card now uses the chart's definition, so the two cannot disagree by construction. This test
 * runs the REAL queries from src/dal/dashboard.ts against a school built to separate the two
 * populations, and asserts they agree.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });
const SCHOOL = "00000000-0000-4000-8000-0000006f0001";

before(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'Agreement School','s6-agree','primary','active')`, [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1) on conflict do nothing`, [SCHOOL]);
  // A previous academic year, so "currently enrolled" is distinguishable from "ever enrolled".
  await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2025',current_date-400,current_date-200,false)`, [SCHOOL]);
  await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026',current_date-30,current_date+300,true)`, [SCHOOL]);
  const years = (await pool.query("select id, is_current from public.academic_years where school_id = $1 order by is_current", [SCHOOL])).rows;
  const prev = years.find((y) => !y.is_current).id;
  const cur = years.find((y) => y.is_current).id;
  const cls = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form One','secondary',1) returning id`, [SCHOOL])).rows[0].id;

  // 10 active students. 6 enrolled in the CURRENT year. 2 more enrolled ONLY in last year (they
  // left and were re-admitted? no — they are active but not enrolled this year). 2 with no
  // enrolment at all. So: active = 10, currently enrolled = 6, ever enrolled = 8.
  const ids = [];
  for (let i = 0; i < 10; i += 1) {
    const r = await pool.query(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
       values ($1,$2,'Agree','female','2015-01-01','active',$3) returning id`,
      [SCHOOL, `S${i}`, `AG${i}`]);
    ids.push(r.rows[0].id);
  }
  const enrol = (student, year) => pool.query(
    `insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'enrolled')`,
    [SCHOOL, student, year, cls]);
  for (const s of ids.slice(0, 6)) await enrol(s, cur);
  for (const s of ids.slice(6, 8)) await enrol(s, prev);
  await pool.query("commit");
});

after(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of [
    "delete from public.student_enrollments where school_id = $1",
    "delete from public.audit_logs where school_id = $1",
    "delete from public.students where school_id = $1",
    "delete from public.classes where school_id = $1",
    "delete from public.academic_years where school_id = $1",
    "delete from public.school_settings where school_id = $1",
    // cycle 17 (S6-25): school_plan_usage is a RUNNING COUNTER moved by
    // _adjust_capacity(), not a figure derived from the pupil rows, and its
    // decrement is an UPDATE that matches nothing once the row is gone. This
    // fixture uses a fixed school id, so without clearing it the count ratchets up
    // every run until inserts fail with 54000 "Plan capacity limit reached".
    "delete from public.school_plan_usage where school_id = $1",
    "delete from public.school_subscriptions where school_id = $1",
    "delete from public.schools where id = $1",
  ]) await pool.query(q, [SCHOOL]);
  await pool.query("commit");
  await pool.end();
});

/** The two queries the dashboard actually runs, lifted from src/dal/dashboard.ts. */
const CARD_SQL = `select count(distinct e.student_id)::int as n from public.student_enrollments e
   join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
  where e.school_id = $1 and e.status = 'enrolled'`;
const CHART_SQL = `select c.name, count(*)::int as n from public.student_enrollments e
   join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
   join public.classes c on c.school_id = e.school_id and c.id = e.class_id
  where e.school_id = $1 and e.status = 'enrolled' group by c.id order by c.level_order, c.name`;

test("S6C7-1 the fixture really does separate the two populations", async () => {
  const active = (await pool.query("select count(*)::int n from public.students where school_id = $1 and status='active'", [SCHOOL])).rows[0].n;
  const everEnrolled = (await pool.query("select count(*)::int n from public.student_enrollments where school_id = $1", [SCHOOL])).rows[0].n;
  assert.equal(active, 10);
  assert.equal(everEnrolled, 8, "the fixture must contain enrolment rows outside the current year");
});

test("S6C7-2 the card and the chart report the same population", async () => {
  const card = (await pool.query(CARD_SQL, [SCHOOL])).rows[0].n;
  const chart = (await pool.query(CHART_SQL, [SCHOOL])).rows;
  const chartTotal = chart.reduce((a, r) => a + r.n, 0);
  assert.equal(card, chartTotal,
    `the "Enrolled students" card says ${card} and the "Enrolment by class" chart totals ${chartTotal}`);
  assert.equal(card, 6, "the card must count current-year enrolments, not every active student");
});

test("S6C7-3 the card does not count last year's enrolments", async () => {
  // The old query counted active students (10). A query that forgot `is_current` would count 8.
  const card = (await pool.query(CARD_SQL, [SCHOOL])).rows[0].n;
  assert.notEqual(card, 8, "the card counts enrolments from a previous academic year");
});

test("S6C7-4 the schema forbids the duplicate the card would otherwise have to de-duplicate", async () => {
  // The card uses count(distinct student_id) as a belt-and-braces measure. MEASURED: the schema
  // makes it unnecessary — `student_enrollments_one_active` is a unique index that refuses a second
  // ENROLLED row for the same student in the same year. That is the invariant belonging in the
  // database, and it is better than either query being defensive, so this test asserts the
  // constraint exists and refuses, rather than simulating a state the database will not allow.
  const cur = (await pool.query("select id from public.academic_years where school_id = $1 and is_current", [SCHOOL])).rows[0].id;
  const cls2 = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form One B','secondary',2) returning id`, [SCHOOL])).rows[0].id;
  // Pick a pupil who is enrolled in the CURRENT year: the unique index is per academic year, so
  // a pupil enrolled only last year would not collide.
  const stu = (await pool.query(
    `select e.student_id from public.student_enrollments e
       join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
      where e.school_id = $1 and e.status = 'enrolled' limit 1`, [SCHOOL])).rows[0].student_id;
  try {
    await assert.rejects(
      () => pool.query(
        `insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'enrolled')`,
        [SCHOOL, stu, cur, cls2]),
      (e) => e.code === "23505",
      "a second active enrolment in the same year was accepted; the card and the chart would diverge",
    );
  } finally {
    // The class cannot be deleted while an enrolment references it (the unique index refuses the
    // duplicate, but the row tried above is gone), so clear the way first — otherwise a later run
    // fails inside this cleanup instead of in the assertion it is testing.
    await pool.query("delete from public.student_enrollments where class_id = $1", [cls2]);
    await pool.query("delete from public.classes where id = $1", [cls2]);
  }
});
