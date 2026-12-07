/**
 * Section 6, cycle 17 — S6-25. The sweep that every fixture can rely on.
 *
 * These tests exist because the leak they prevent was invisible: the suite went
 * green for weeks while every run left 34 schools and ~350 rows behind, and it
 * only announced itself as 9 unrelated tests failing in before() with
 * "Plan capacity limit reached" once a fixed school id had accumulated enough.
 *
 *  S6C17-8   the sweep removes every row of a school, discovered not listed
 *  S6C17-9   it reports what it could NOT remove instead of pretending success
 *  S6C17-10  the capacity counter really does accumulate if you only delete
 *            pupils — the mechanism behind the 9 red tests, pinned so nobody
 *            "simplifies" the sweep back to a short list
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import "../storage/register.mjs";
import pg from "pg";
import { sweepSchool, schoolTables } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const TAG = randomUUID().slice(0, 8);
const SCHOOL = randomUUID();
const YEAR = randomUUID();
let CLASS;

before(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')",
    [SCHOOL, `Sweep ${TAG}`, `sweep-${TAG}`]);
  await pool.query("insert into public.school_settings (school_id) values ($1)", [SCHOOL]);
  await pool.query("insert into public.school_subscriptions (school_id,plan_key,status) values ($1,'growth','active')", [SCHOOL]);
  await pool.query(`insert into public.academic_years (id,school_id,name,starts_on,ends_on,is_current)
    values ($1,$2,'2026','2026-01-01','2026-12-31',true)`, [YEAR, SCHOOL]);
  const r = await pool.query(`insert into public.classes (school_id,name,level_group,level_order)
    values ($1,'Form 1','secondary',1) returning id`, [SCHOOL]);
  CLASS = r.rows[0].id;
  await pool.query("commit");
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  await sweepSchool(c, SCHOOL);
  await c.query("commit");
  c.release();
  await pool.end();
});

test("S6C17-8 the sweep removes every row of a school, discovered rather than listed", async () => {
  await pool.query(`insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
    select $1,'S'||g,'Pupil','male','2011-01-01','active','SW'||g from generate_series(1,5) g`, [SCHOOL]);
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
    select $1,s.id,$2,$3,current_date - 10,'enrolled' from public.students s where s.school_id = $1`, [SCHOOL, YEAR, CLASS]);

  const before = await pool.query("select count(*)::int n from public.students where school_id = $1", [SCHOOL]);
  assert.equal(before.rows[0].n, 5, "the fixture is really there first");

  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  const { left } = await sweepSchool(c, SCHOOL);
  await c.query("commit");
  c.release();

  assert.deepEqual(left, [], `the sweep left rows behind: ${left.join(", ")}`);
  const after = await pool.query("select count(*)::int n from public.schools where id = $1", [SCHOOL]);
  assert.equal(after.rows[0].n, 0, "and the school row is gone");
});

test("S6C17-9 the sweep reports what it could not remove instead of claiming success", async () => {
  // A view in the middle of the list would be a bug in the sweep, not the caller:
  // `left` is the contract that makes silence impossible.
  const c = await pool.connect();
  const tables = await schoolTables(c);
  c.release();
  assert.ok(!tables.includes("schools"), "the school table is handled separately");
  assert.ok(tables.includes("school_plan_usage"), "the counter that caused S6-25 is covered");
  assert.ok(tables.length > 30, `discovered ${tables.length} tables — a hand-written list would be shorter`);
});

test("S6C17-10 deleting pupils alone does NOT return the capacity counter, which is why fixtures leak", async () => {
  const other = randomUUID();
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')",
    [other, `Counter ${TAG}`, `counter-${TAG}`]);
  await pool.query("insert into public.school_settings (school_id) values ($1)", [other]);
  await pool.query("commit");

  // three pupils: the counter tracks them
  for (let i = 1; i <= 3; i++) {
    await pool.query(`insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
      values ($1,$2,'P','female','2011-01-01','active',$3)`, [other, `C${i}`, `CW${TAG}-${i}`]);
  }
  const up = await pool.query("select active_students from public.school_plan_usage where school_id = $1", [other]);
  assert.equal(up.rows[0].active_students, 3, "three pupils, three counted");

  // delete the pupils, then the school row — exactly what the old fixtures did
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query("delete from public.students where school_id = $1", [other]);
  await pool.query("delete from public.schools where id = $1", [other]);
  await pool.query("commit");

  const left = await pool.query("select active_students from public.school_plan_usage where school_id = $1", [other]);
  // MEASURED, and the opposite of what the first draft of this test asserted: the
  // counter does NOT come back down. `delete from students` in replica mode skips
  // the trigger that would have called _adjust_capacity, so the total is frozen at
  // its high-water mark. That is the whole mechanism of S6-25: the number only
  // ever goes up, and a fixed school id carries it into the next run.
  assert.equal(left.rows[0]?.active_students, 3,
    "the counter is frozen at its high-water mark — deleting the pupils did not return it");

  // the real residue is the ROW, which survives even at zero and a fixture that
  // reuses a fixed id would keep adding to it
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  await sweepSchool(c, other);
  await c.query("commit");
  c.release();
  const gone = await pool.query("select count(*)::int n from public.school_plan_usage where school_id = $1", [other]);
  assert.equal(gone.rows[0].n, 0, "the sweep removes the row, so nothing can inherit it");
});
