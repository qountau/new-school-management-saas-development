/**
 * Section 4, cycle 13 — the retention boundary, measured rather than assumed.
 *
 * The owner asked two questions that deserve a property, not a claim:
 *   "Does the purge delete correctly, and can it cross tenants?"
 *
 * MEASURED here, in one place, so the answers cannot drift:
 *   * NO purge/retention function accepts a school argument. A tenant cannot name another
 *     school, so no purge can be aimed at one (asserted structurally, C13-1).
 *   * The purge functions are not executable by `authenticated` at all (C13-2).
 *   * The purge deletes exactly the rows the policy describes and nothing else: an archived,
 *     unreferenced, older-than-window student goes; an archived student WITH a reference stays;
 *     an ACTIVE old student stays (C13-3).
 *   * Bodies are replaced with a marker rather than nulled, and rows younger than the window
 *     are untouched (C13-4).
 *   * Audit logs are reported and never deleted (C13-5).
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
    return { error: e.message, rows: [] };
  } finally {
    await tenant.query("reset role").catch(() => undefined);
    await tenant.query("select set_config('request.jwt.claim.sub','',true)").catch(() => undefined);
  }
}

let U, A, year, cls;

/** Age a student past the window. The students_set_updated_at trigger rewrites updated_at,
 *  so the row is aged with the trigger disabled — otherwise the fixture silently stays young
 *  and the test measures nothing (measured the hard way). */
async function age(id, days) {
  await q("alter table public.students disable trigger students_set_updated_at");
  await q("update public.students set updated_at = now() - make_interval(days => $2) where id=$1", [id, days]);
  await q("alter table public.students enable trigger students_set_updated_at");
}
async function student(status, enrolled) {
  const id = (await q(`insert into public.students (school_id,admission_number,first_name,last_name,gender,date_of_birth,status)
    values ($1,$2,'Purge','Subject','female','2015-03-01',$3) returning id`, [A, `ADM-${randomUUID().slice(0, 8)}`, status])).rows[0].id;
  if (enrolled) {
    await q("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status,enrolled_on) values ($1,$2,$3,$4,'enrolled','2026-01-05')",
      [A, id, year, cls]);
  }
  return id;
}
const exists = async (id) => (await q("select count(*)::int n from public.students where id=$1", [id])).rows[0].n === 1;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  U = { platform: randomUUID(), owner: randomUUID() };
  for (const [k, id] of Object.entries(U)) {
    await q("insert into auth.users(id,email) values($1,$2)", [id, `c13-${k}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.owner, `C13 ${tag}`, `c13-${tag}`, "primary"])).rows[0].s;
  year = (await q("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-05','2026-12-04',true) returning id", [A])).rows[0].id;
  cls = (await q("insert into public.classes (school_id,name,level_group,level_order) values ($1,'F1','primary',1) returning id", [A])).rows[0].id;
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

test("C13-1 no purge or retention function can be aimed at a school", async () => {
  const r = await q(`select p.proname, pg_get_function_identity_arguments(p.oid) a
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and (proname ilike '%purge%' or proname ilike '%retention%')`);
  assert.ok(r.rows.length > 0, "no purge/retention functions found — has the feature been removed?");
  const aimed = r.rows.filter((f) => /school|p_school/.test(f.a));
  assert.deepEqual(aimed, [], "a purge function now takes a school argument: cross-tenant purge is newly possible");
});

test("C13-2 a tenant cannot execute any purge function", async () => {
  for (const fn of ["purge_message_bodies", "purge_notification_bodies", "purge_deleted_file_rows", "purge_archived_students"]) {
    const r = await as(U.owner, `select public.${fn}(400,true,100) v`);
    assert.ok(r.error, `${fn} executed for a tenant`);
    assert.match(r.error, /permission denied|does not exist/i);
  }
});

test("C13-3 the student purge is exact: aged+archived+unreferenced only", async () => {
  const clean = await student("archived", false);
  const referenced = await student("archived", true);
  const active = await student("active", false);
  for (const id of [clean, referenced, active]) await age(id, 200);

  const dry = (await q("select public.purge_archived_students(90,true,100) v")).rows[0].v;
  assert.ok(dry >= 1, "the dry run saw nothing to purge; the fixture is wrong, not the code");
  assert.ok(await exists(clean), "a dry run deleted a row");

  const live = (await q("select public.purge_archived_students(90,false,100) v")).rows[0].v;
  assert.equal(live, dry, "the live run did not match what the dry run reported");
  assert.equal(await exists(clean), false, "an aged, archived, unreferenced student was not purged");
  assert.equal(await exists(referenced), true, "a REFERENCED student was purged — billing and attendance history would be orphaned");
  assert.equal(await exists(active), true, "an ACTIVE student was purged");
});

test("C13-4 bodies are replaced, not nulled, and young rows are untouched", async () => {
  // message_outbox requires a student OR guardian (CHECK), so the row points at a real child.
  const child = await student("active", false);
  const mk = async (ageDays) => (await q(`insert into public.message_outbox
    (school_id,student_id,subject,body,channel,status,created_by,created_at)
    values ($1,$2,'Subject','Original private body','sms','sent',$3, now() - make_interval(days => $4)) returning id`,
    [A, child, U.owner, ageDays])).rows[0].id;
  const oldId = await mk(400);
  const youngId = await mk(10);

  assert.equal((await q("select public.purge_message_bodies(365,false,100) v")).rows[0].v, 1);
  const oldBody = (await q("select body from public.message_outbox where id=$1", [oldId])).rows[0].body;
  const youngBody = (await q("select body from public.message_outbox where id=$1", [youngId])).rows[0].body;
  assert.notEqual(oldBody, "Original private body", "the aged body survived the purge");
  assert.match(oldBody, /removed: retention/, "the body was nulled instead of marked, losing the delivery record");
  assert.equal(youngBody, "Original private body", "a body inside the retention window was purged");
});

test("C13-5 audit logs are reported, never deleted", async () => {
  // MEASURED in CI: this used to compare a GLOBAL row count before and after, and failed with
  // 2186 !== 2185 when a row appeared in between. That row was not the retention job's doing —
  // `audit_logs` carries an append-only trigger, and every suite that inserts a school (or
  // updates a membership) writes one. Comparing whole-table counts measures the other suites,
  // not the function, and on a quiet machine the result is 0 !== 0 and proves nothing.
  //
  // Two assertions replace it: the reported number matches the rows that ARE past retention, and
  // the rows present before the call are all still present after it.
  const before = new Set((await q("select id from public.audit_logs")).rows.map((r) => r.id));
  const expected = (await q(
    "select count(*)::int n from public.audit_logs where created_at < now() - interval '365 days'"
  )).rows[0].n;
  const reported = (await q("select public.report_audit_logs_past_retention(365) v")).rows[0].v;
  assert.equal(Number(reported), expected, "the reported count does not match the rows past retention");

  const surviving = new Set((await q("select id from public.audit_logs")).rows.map((r) => r.id));
  const deleted = [...before].filter((id) => !surviving.has(id));
  assert.deepEqual(deleted, [], "the retention job deleted audit rows");
});
