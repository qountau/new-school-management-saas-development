/**
 * Section 4, cycle 8 — finding C8-01 (Medium): a revoked guardian kept reading
 * guardian-audience announcements.
 *
 * MEASURED before the fix, with one linked child, link active then revoked:
 *   linked  -> parent reads ["Everyone","Guardians only"]
 *   revoked -> parent reads ["Everyone","Guardians only"]   <-- still visible
 *   notify_announcement after revocation: 0 rows            <-- fan-out already correct
 * So the system withheld the notification but not the announcement body.
 *
 * Root cause: public.is_school_guardian (referenced only by announcements_select) asked whether
 * a guardians row existed for the caller, while notify_announcement and is_guardian_of both
 * require an ACTIVE student_guardians link. The audience helper outlived the relationship.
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
const titles = async (user) =>
  (await as(user, "select title from public.announcements order by title")).rows.map((r) => r.title);

const U = {};
let A, B, student, guardian, annGuardians, annStaff;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "owner", "ownerB", "parent", "teacher"]) {
    U[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[n], `c8-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `C8A ${tag}`, `c8a-${tag}`, "primary"])).rows[0].s;
  B = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.ownerB, `C8B ${tag}`, `c8b-${tag}`, "primary"])).rows[0].s;

  const roleIn = async (school, key) => (await q("select id from public.roles where school_id=$1 and key=$2", [school, key])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c8-parent.${tag}@s4.test.local`, await roleIn(A, "parent")]);
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c8-teacher.${tag}@s4.test.local`, await roleIn(A, "teacher")]);

  student = (await q("insert into public.students (school_id,admission_number,first_name,last_name,gender,date_of_birth,status) values ($1,$2,'Linked','Child','female','2015-03-01','active') returning id",
    [A, `ADM-${randomUUID().slice(0, 8)}`])).rows[0].id;
  guardian = (await q("insert into public.guardians (school_id,full_name,phone,user_id) values ($1,'Parent Eight','+255700000008',$2) returning id",
    [A, U.parent])).rows[0].id;
  await q("insert into public.student_guardians (school_id,student_id,guardian_id,relationship,is_primary,active) values ($1,$2,$3,'mother',true,true)",
    [A, student, guardian]);

  const mk = async (school, title, audience) => (await q(
    "insert into public.announcements (school_id,title,body,audience,status,publish_on,created_by) values ($1,$2,$3,$4,'published',current_date,$5) returning id",
    [school, title, `${title} body`, audience, U.owner])).rows[0].id;
  annGuardians = await mk(A, "Guardians only", "guardians");
  annStaff = await mk(A, "Staff only", "staff");
  await mk(A, "Everyone", "all");
  await mk(B, "Other school", "all");
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

test("C8-1 a linked guardian reads guardian announcements", async () => {
  assert.deepEqual(await titles(U.parent), ["Everyone", "Guardians only"]);
});

test("C8-2 the audience is not a suggestion: a guardian cannot read staff-only news", async () => {
  assert.ok(!(await titles(U.parent)).includes("Staff only"));
});

test("C8-3 staff read staff and general news, not guardian-only news", async () => {
  assert.deepEqual(await titles(U.teacher), ["Everyone", "Staff only"]);
});

test("C8-4 revoking the link removes guardian-audience announcements immediately", async () => {
  await q("update public.student_guardians set active=false where school_id=$1 and guardian_id=$2", [A, guardian]);
  assert.deepEqual(await titles(U.parent), ["Everyone"], "a revoked guardian still reads guardian-only announcements");
  assert.equal((await as(U.parent, "select public.is_school_guardian($1) v", [A])).rows[0].v, false);
});

test("C8-5 the notification fan-out agrees with the reader (they must not diverge)", async () => {
  // This is the property that exposed the bug: the fan-out already refused to notify, so a
  // readable announcement with no notification was internally inconsistent.
  const n = (await as(U.owner, "select public.notify_announcement($1,$2) n", [A, annGuardians])).rows[0].n;
  assert.equal(n, 0, "a revoked guardian was notified");
  const own = (await as(U.parent, "select count(*)::int n from public.notifications")).rows[0].n;
  assert.equal(own, 0);
});

test("C8-6 re-linking restores access, so the change is a relationship check and not a lockout", async () => {
  await q("update public.student_guardians set active=true where school_id=$1 and guardian_id=$2", [A, guardian]);
  assert.deepEqual(await titles(U.parent), ["Everyone", "Guardians only"]);
  const n = (await as(U.owner, "select public.notify_announcement($1,$2) n", [A, annGuardians])).rows[0].n;
  assert.equal(n, 1, "a re-linked guardian was not notified");
});

test("C8-7 a guardian of another school sees nothing here, and a guardian-role member without a child sees nothing", async () => {
  assert.deepEqual(await titles(U.ownerB), ["Other school"]);
  // A parent-role membership with no guardians row: is_school_guardian must be false.
  const stranger = randomUUID();
  await q("insert into auth.users(id,email) values($1,$2)", [stranger, `c8-stranger.${tag}@s4.test.local`]);
  const roleId = (await q("select id from public.roles where school_id=$1 and key='parent'", [A])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c8-stranger.${tag}@s4.test.local`, roleId]);
  assert.deepEqual(await titles(stranger), ["Everyone"]);
  assert.equal((await as(stranger, "select public.is_school_guardian($1) v", [A])).rows[0].v, false);
});
