/**
 * Section 4, cycle 2 — finding C2-03: the CSV export walks around the scoping.
 *
 * `EXPORTS.students.sql` filters on `s.school_id = $1` and nothing else. The route authorises
 * with `reports.export` + `students.view`. Since cycle 1 a teacher holds `students.view` but
 * may only see their own classes — so the ROUTE and the TABLE now disagree, and the export is
 * the path that wins: a teacher who cannot open another class's pupil record in the UI can
 * download every pupil in the school as a spreadsheet.
 *
 * MEASURED: running the export query as a class-scoped teacher returned the whole school.
 *
 * The fix states the rule once — `public.export_visible_student_ids(school)` — and the export
 * intersects with it, so the export cannot drift from the policy again.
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
let A, mine, theirs;

const STUDENT_EXPORT = `select s.admission_number, s.first_name, s.last_name
  from public.students s
  where s.school_id = $1
    and s.id in (select public.export_visible_student_ids($1))
  order by s.admission_number`;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "owner", "teacher"]) {
    U[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[n], `c2x-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `C2X ${tag}`, `c2x-${tag}`, "primary"])).rows[0].s;
  const role = async (k) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, k])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c2x-teacher.${tag}@s4.test.local`, await role("teacher")]);

  const year = (await q(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
      values ($1,'2026','2026-01-05','2026-12-04',true) returning id`, [A])).rows[0].id;
  const mkClass = async (n) => (await q(`insert into public.classes (school_id,name,level_group,level_order) values ($1,$2,'primary',1) returning id`, [A, n])).rows[0].id;
  const classA = await mkClass("Form 1");
  const classB = await mkClass("Form 2");
  const subject = (await q("insert into public.subjects (school_id,name,code) values ($1,'Maths','MTH') returning id", [A])).rows[0].id;
  const membership = (await q("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.teacher])).rows[0].id;
  await q(`insert into public.teacher_assignments (school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
      values ($1,$2,$3,$4,$5,true)`, [A, year, membership, classA, subject]);

  const mk = async (first, cls) => {
    const id = randomUUID();
    await q(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status)
        values ($1,$2,$3,$4,'Pupil','female','2015-03-01','active')`, [id, A, `ADM-${randomUUID().slice(0, 8)}`, first]);
    await q(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status,enrolled_on)
        values ($1,$2,$3,$4,'enrolled','2026-01-05')`, [A, id, year, cls]);
    return id;
  };
  mine = await mk("Mine", classA);
  theirs = await mk("Theirs", classB);
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

test("C2-6 the students export contains only the teacher's own pupils", async () => {
  const rows = (await as(U.teacher, STUDENT_EXPORT, [A])).rows;
  assert.equal(rows.length, 1, "the export did not narrow to the teacher's class");
  assert.equal(rows[0].first_name, "Mine");
});

test("C2-7 the headmaster's export still contains the whole school", async () => {
  const rows = (await as(U.owner, STUDENT_EXPORT, [A])).rows;
  assert.equal(rows.length, 2, "the headmaster's export lost pupils");
});

test("C2-8 the export helper agrees with the students policy row by row", async () => {
  for (const sid of [mine, theirs]) {
    const viaPolicy = (await as(U.teacher, "select count(*)::int n from public.students where id=$1", [sid])).rows[0].n;
    const viaExport = (await as(U.teacher, "select count(*)::int n from public.export_visible_student_ids($1) x where x = $2", [A, sid])).rows[0].n;
    assert.equal(viaExport, viaPolicy, `export and policy disagree for ${sid === mine ? "own" : "other"} pupil`);
  }
});

test("C2-9 a teacher cannot widen the export by asking for another school's id", async () => {
  const other = randomUUID();
  const rows = (await as(U.teacher, STUDENT_EXPORT, [other])).rows;
  assert.equal(rows.length, 0, "an export for an unrelated school returned rows");
});
