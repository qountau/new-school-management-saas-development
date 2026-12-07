/**
 * Section 6, cycle 10 — leaving the school, historical registers, and the timetable boundary.
 *
 * Two defects measured through the app's own paths:
 *
 *  S6-15  Withdrawal (`set_student_status`, what `changeStatusAction` calls) set
 *         `students.status='withdrawn'` but left the enrolment `status='enrolled', ended_on=null`.
 *         Every "currently enrolled" count reads the enrolment, so a departed pupil stayed on the
 *         dashboard's "Enrolled students" card and in the "Enrolment by class" chart.
 *
 *  S6-14  Eligibility for a register was judged from the *current* state, so once a pupil withdrew
 *         a correction to a register dated BEFORE they left was refused (22023) and a missed day
 *         could not be backfilled. Attendance is a historical fact.
 *
 * The rule now: a pupil belongs to a register dated D when their placement covers D. That keeps
 * the cycle-8 guard intact in both directions — a pupil enrolled from today is still refused on
 * yesterday's register, and one who left ten days ago is refused on yesterday's but accepted on a
 * register from while they were enrolled.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });
const SCHOOL = "00000000-0000-4000-8000-000000d01001";
const USER = "00000000-0000-4000-8000-000000d01002";
const ROLE = "00000000-0000-4000-8000-000000d01003";
let YEAR, CLASS, STAYS, GOES;

const CLEAN = [
  "delete from public.attendance_corrections where school_id = $1",
  "delete from public.attendance_records where school_id = $1",
  "delete from public.attendance_sessions where school_id = $1",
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

async function asActor(fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [USER]);
    await c.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
    const out = await fn(c);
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
  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'Leavers School','s6-leave','secondary','active')`, [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1)`, [SCHOOL]);
  await pool.query(`insert into auth.users (id,email) values ($1,'leavers@example.invalid') on conflict do nothing`, [USER]);
  await pool.query(`insert into public.roles (id,school_id,key,name) values ($1,$2,'s6_leave','Leavers')`, [ROLE, SCHOOL]);
  await pool.query(
    `insert into public.role_permissions (school_id,role_id,permission_id)
     select $1,$2,p.id from public.permissions p
      where p.key in ('attendance.record','attendance.view','attendance.correct','students.view','students.update','students.archive')`,
    [SCHOOL, ROLE]);
  const mem = (await pool.query(`insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`, [SCHOOL, USER])).rows[0].id;
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, mem, ROLE]);
  YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [SCHOOL])).rows[0].id;
  CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form One','secondary',1) returning id`, [SCHOOL])).rows[0].id;
  const mk = async (name, no) => (await pool.query(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,$2,'Pupil','male','2010-01-01','active',$3) returning id`, [SCHOOL, name, no])).rows[0].id;
  STAYS = await mk('Stays', 'L1');
  GOES = await mk('Goes', 'L2');
  // Both enrolled a month ago, so yesterday's register is a day they were both on roll.
  for (const s of [STAYS, GOES]) {
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
      values ($1,$2,$3,$4,current_date - 30,'enrolled')`, [SCHOOL, s, YEAR, CLASS]);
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

test("S6C10-1 withdrawal closes the enrolment, so a departed pupil stops counting as enrolled", async () => {
  await asActor(async (c) => {
    const before = (await c.query(
      `select count(*)::int n from public.student_enrollments e
         join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
        where e.school_id = $1 and e.status = 'enrolled'`, [SCHOOL])).rows[0].n;
    assert.equal(before, 2);
    await c.query("select public.set_student_status($1,'withdrawn')", [GOES]);
    const after = (await c.query(
      `select count(*)::int n from public.student_enrollments e
         join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
        where e.school_id = $1 and e.status = 'enrolled'`, [SCHOOL])).rows[0].n;
    assert.equal(after, 1, "a withdrawn pupil is still counted as enrolled on the dashboard");
    const row = (await c.query(`select status, ended_on from public.student_enrollments where school_id=$1 and student_id=$2`, [SCHOOL, GOES])).rows[0];
    assert.equal(row.status, "left");
    assert.ok(row.ended_on, "the placement has no end date, so history cannot be judged as-of a date");
  });
});

test("S6C10-2 a correction to a register dated before the pupil left is still accepted", async () => {
  // One transaction for the whole scenario: `asActor` rolls back, so a register created in one call
  // would not exist for the next.
  await asActor(async (c) => {
    const y = (await c.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
      values ($1,$2,current_date - 1,$3) returning id`, [SCHOOL, CLASS, USER])).rows[0].id;
    const rec = (await c.query(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by)
      values ($1,$2,$3,'present',$4) returning id`, [SCHOOL, y, GOES, USER])).rows[0].id;
    // the pupil leaves after that register was taken
    await c.query("select public.set_student_status($1,'withdrawn')", [GOES]);
    // correcting yesterday's mark must still be possible
    await c.query("select public.correct_attendance($1,$2,'late','Guardian telephoned after the fact')", [SCHOOL, rec]);
    const audit = (await c.query(
      "select old_status,new_status from public.attendance_corrections where record_id=$1 order by id desc limit 1", [rec])).rows[0];
    assert.deepEqual([audit.old_status, audit.new_status], ["present", "late"],
      "the correction was accepted but did not record the change");
  });
});

test("S6C10-3 a missed day before the pupil left can be backfilled", async () => {
  await assert.doesNotReject(() => asActor(async (c) => {
    const d = (await c.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
      values ($1,$2,current_date - 2,$3) returning id`, [SCHOOL, CLASS, USER])).rows[0].id;
    await c.query(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by)
      values ($1,$2,$3,'present',$4)`, [SCHOOL, d, GOES, USER]);
  }), "backfilling a register from while the pupil was enrolled was refused");
});

test("S6C10-4 a pupil enrolled from today cannot be marked on yesterday's register", async () => {
  // The cycle-8 guard, still intact in the other direction.
  const later = await pool.query(`insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
    values ($1,'Later','Joiner','male','2010-01-01','active','L9') returning id`, [SCHOOL]);
  const id = later.rows[0].id;
  try {
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
      values ($1,$2,$3,$4,current_date,'enrolled')`, [SCHOOL, id, YEAR, CLASS]);
    const m = await asActor(async (c) => {
      const y = (await c.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
        values ($1,$2,current_date - 3,$3) returning id`, [SCHOOL, CLASS, USER])).rows[0].id;
      return (await c.query("select public.attendance_record_matches_enrolment($1,$2,$3) m", [SCHOOL, y, id])).rows[0].m;
    });
    assert.equal(m, false, "a pupil enrolled today was accepted on a register from before they joined");
  } finally {
    await pool.query(`delete from public.student_enrollments where school_id=$1 and student_id=$2`, [SCHOOL, id]);
    await pool.query(`delete from public.students where school_id=$1 and id=$2`, [SCHOOL, id]).catch(() => {});
  }
});

test("S6C10-5 a pupil who left ten days ago is refused on yesterday and accepted on a register from before", async () => {
  const id = (await pool.query(`insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
    values ($1,'Gone','Already','male','2010-01-01','withdrawn','L8') returning id`, [SCHOOL])).rows[0].id;
  try {
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,ended_on,status)
      values ($1,$2,$3,$4,current_date - 30, current_date - 10,'left')`, [SCHOOL, id, YEAR, CLASS]);
    const [yesterday, longAgo] = await asActor(async (c) => {
      const a = (await c.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
        values ($1,$2,current_date - 4,$3) returning id`, [SCHOOL, CLASS, USER])).rows[0].id;
      const b = (await c.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
        values ($1,$2,current_date - 20,$3) returning id`, [SCHOOL, CLASS, USER])).rows[0].id;
      return [
        (await c.query("select public.attendance_record_matches_enrolment($1,$2,$3) m", [SCHOOL, a, id])).rows[0].m,
        (await c.query("select public.attendance_record_matches_enrolment($1,$2,$3) m", [SCHOOL, b, id])).rows[0].m,
      ];
    });
    assert.equal(yesterday, false, "a pupil who left ten days ago was accepted on a register from four days ago");
    assert.equal(longAgo, true, "a register from while the pupil was enrolled refused them");
  } finally {
    await pool.query(`delete from public.student_enrollments where school_id=$1 and student_id=$2`, [SCHOOL, id]).catch(() => {});
    await pool.query(`delete from public.students where school_id=$1 and id=$2`, [SCHOOL, id]).catch(() => {});
  }
});

test("S6C10-6 a teacher and a room cannot be double-booked (timetable boundary, already enforced)", async () => {
  // Verified here rather than assumed: the interval trigger predates this section, and the point of
  // this test is that it still refuses after everything cycles 8-10 changed.
  // The fixture is re-runnable. The unique index is on lower(name), which ON CONFLICT cannot
  // express without a matching index definition, so this reads first.
  let subject = (await pool.query(`select id from public.subjects where school_id=$1 and lower(name)='physics'`, [SCHOOL])).rows[0]?.id;
  if (!subject) {
    subject = (await pool.query(`insert into public.subjects (school_id,name,code) values ($1,'Physics','PHY') returning id`, [SCHOOL])).rows[0].id;
  }
  await pool.query(`insert into public.class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)`, [SCHOOL, CLASS, subject]);
  const other = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form Two','secondary',2) returning id`, [SCHOOL])).rows[0].id;
  await pool.query(`insert into public.class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)`, [SCHOOL, other, subject]);
  const mem = (await pool.query(`select id from public.school_memberships where school_id=$1 and user_id=$2`, [SCHOOL, USER])).rows[0].id;
  const slot = (cls, room) => pool.query(
    `insert into public.timetable_slots (school_id,academic_year_id,class_id,weekday,period,subject_id,membership_id,room,starts_at,ends_at)
     values ($1,$2,$3,1,1,$4,$5,$6,'08:00','08:40')`, [SCHOOL, YEAR, cls, subject, mem, room]);
  await pool.query(`delete from public.timetable_slots where school_id=$1`, [SCHOOL]);
  await slot(CLASS, "Lab 1");
  await assert.rejects(() => slot(other, "Lab 2"), (e) => e.code === "23505", "the same teacher was booked in two classes at once");
  await assert.rejects(() => slot(other, "lab 1 "), (e) => e.code === "23505", "the same room was booked twice at the same time");
});
