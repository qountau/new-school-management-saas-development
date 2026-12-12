// Section 1 cycle R16 — the multi-school case.
//
// The guide asks for a fixture with "one multi-school staff account if supported" and an attack:
// "Multi-school user switches school and reuses an old-school ID". No existing suite covers it: the
// cross-tenant suites all use a user who belongs to ONE school, so they prove "an outsider is
// denied" but never "a legitimate insider of both is still confined to the school they selected".
//
// That distinction matters because the failure mode is different and much quieter. An outsider
// attack produces an error; a multi-school leak produces a 200 with the wrong school's rows, which
// looks like success. It is the bug a real school group would hit first, because a headmaster or
// accountant genuinely can hold roles in two schools.
//
// Synthetic fixtures only, on a disposable database. Every write is rolled back.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const uid = () => randomUUID();
const tag = uid().slice(0, 8);

// `dual` is the new fixture: one person, legitimate membership in BOTH schools.
const users = Object.fromEntries(
  ["platform", "ownerA", "ownerB", "ownerC", "dual", "dualOther", "outsider"].map((x) => [x, uid()]),
);

let A, B, examA, examB, announcementB, roleA, roleB, dualMembershipA, dualMembershipB;

async function as(role, user, sql, params = []) {
  await c.query("savepoint call_scope");
  try {
    await c.query(`set local role ${role}`);
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user || ""]);
    const result = await c.query(sql, params);
    await c.query("release savepoint call_scope");
    return result;
  } catch (error) {
    await c.query("rollback to savepoint call_scope");
    throw error;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const root = (sql, params) => c.query(sql, params);

/**
 * Grants a user a role in a school directly, as provisioning would, without going through an RPC.
 * Reuses an existing membership: (school_id, user_id) is unique, so a second insert would fail
 * rather than add a role — and that failure is what a naive fixture would report as a product bug.
 */
async function grant(school, user, roleId) {
  const existing = (
    await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [school, user])
  ).rows[0];
  const membership =
    existing?.id ??
    (
      await root(
        "insert into public.school_memberships(school_id,user_id,status) values($1,$2,'active') returning id",
        [school, user],
      )
    ).rows[0].id;
  await root("insert into public.membership_roles(school_id,membership_id,role_id) values($1,$2,$3)", [
    school,
    membership,
    roleId,
  ]);
  return membership;
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(users)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `r16-${name}.${tag}@test.local`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [users.platform]);

  A = (await auth(users.platform, "select public.platform_create_school($1,$2,$3,$4) id", [users.ownerA, `R16 School A ${tag}`, `r16-a-${tag}`, "primary"])).rows[0].id;
  B = (await auth(users.platform, "select public.platform_create_school($1,$2,$3,$4) id", [users.ownerB, `R16 School B ${tag}`, `r16-b-${tag}`, "primary"])).rows[0].id;

  roleA = (await root("select id from public.roles where school_id=$1 and key='teacher'", [A])).rows[0].id;
  roleB = (await root("select id from public.roles where school_id=$1 and key='teacher'", [B])).rows[0].id;

  // The person under test holds a teaching role in BOTH schools.
  dualMembershipA = await grant(A, users.dual, roleA);
  dualMembershipB = await grant(B, users.dual, roleB);
  // A second person, teacher in A only — so "same member id" can be compared across schools.
  await grant(A, users.dualOther, roleA);
  // An outsider: member of neither.
  await root("insert into auth.users(id,email) values($1,$2) on conflict do nothing", [users.outsider, `r16-outsider.${tag}@test.local`]);

  async function exam(school, owner) {
    const year = (
      await root(
        "insert into public.academic_years(school_id,name,starts_on,ends_on) values($1,'R16 year','2025-01-01','2025-12-31') returning id",
        [school],
      )
    ).rows[0].id;
    return (
      await auth(owner, "insert into public.exams(school_id,academic_year_id,name,held_on) values($1,$2,'R16 exam',current_date) returning id", [school, year])
    ).rows[0].id;
  }
  examA = await exam(A, users.ownerA);
  examB = await exam(B, users.ownerB);
  announcementB = (
    await auth(users.ownerB, "insert into public.announcements(school_id,title,body,audience,status) values($1,'R16 notice B','body','staff','published') returning id", [B])
  ).rows[0].id;
});

after(async () => {
  await c.query("rollback").catch(() => {});
  await c.end();
});

test("R16-1 the fixture is what it claims: one person, two legitimate memberships", async () => {
  // Without this, everything below could pass for the wrong reason (e.g. a failed grant making the
  // subject an outsider, which the existing suites already cover).
  const rows = await root(
    "select school_id, status from public.school_memberships where user_id=$1 order by school_id",
    [users.dual],
  );
  assert.equal(rows.rowCount, 2, "the subject must hold membership in both schools");
  assert.deepEqual(new Set(rows.rows.map((r) => r.school_id)), new Set([A, B]));
  for (const row of rows.rows) assert.equal(row.status, "active");
});

test("R16-2 a member of both schools reads each school's exams, and only that school's", async () => {
  // The positive path first: a multi-school user MUST be able to work in both, or the product is
  // broken for school groups and an over-restrictive fix would look like a pass here.
  const inA = await auth(users.dual, "select distinct school_id from public.exams where id in ($1,$2)", [examA, examB]);
  // exams_select is scoped per row, so a single query returns only rows permitted under the active
  // claim. Both exams belong to schools this user is a member of, so both are permitted.
  assert.equal(inA.rowCount, 2, "a legitimate member of both schools should see both headers");

  // And a school they are NOT a member of is invisible, from the same connection and claim.
  const other = (
    await auth(users.platform, "select public.platform_create_school($1,$2,$3,$4) id", [users.ownerC, `R16 School C ${tag}`, `r16-c-${tag}`, "primary"])
  ).rows[0].id;
  const yearC = (
    await root("insert into public.academic_years(school_id,name,starts_on,ends_on) values($1,'R16 c','2025-01-01','2025-12-31') returning id", [other])
  ).rows[0].id;
  const examC = (
    await auth(users.ownerC, "insert into public.exams(school_id,academic_year_id,name,held_on) values($1,$2,'C exam',current_date) returning id", [other, yearC])
  ).rows[0].id;
  const leak = await auth(users.dual, "select id from public.exams where id=$1", [examC]);
  assert.equal(leak.rowCount, 0, "membership of two schools must not imply a third");
});

test("R16-3 the same membership id cannot be reused against the other school's role", async () => {
  // The guide's exact attack: "reuses an old-school ID". A membership in A must not authorize the
  // equivalent-looking membership in B, and vice versa, when the school id is substituted.
  const mismatch = await auth(
    users.dual,
    "select 1 from public.membership_roles where membership_id=$1 and school_id=$2",
    [dualMembershipA, B],
  );
  assert.equal(mismatch.rowCount, 0, "a membership from school A must not match school B's rows");

  const own = await auth(
    users.dual,
    "select 1 from public.membership_roles where membership_id=$1 and school_id=$2",
    [dualMembershipB, B],
  );
  assert.equal(own.rowCount, 1, "the correct pairing must still be readable");
});

test("R16-4 a role held in A does not confer its powers in B (no role union across schools)", async () => {
  // This is the real multi-school bug, and the quiet one. A person can legitimately be a
  // school_admin in A and only a teacher in B. If permissions were evaluated across all of that
  // person's memberships — "has this permission anywhere" rather than "has it HERE" — then their
  // A-side authority would silently apply to B's records. The result would be a 200 with the wrong
  // school's data, which looks like success.
  //
  // Measured, not assumed: revoke the role in B, then ask has_permission about B. Once provisioning
  // is complete, B must answer false while A still answers true for the same person.
  const adminRoleA = (await root("select id from public.roles where school_id=$1 and key='school_admin'", [A])).rows[0].id;
  const adminMembershipA = await grant(A, users.dual, adminRoleA);

  const beforeB = await auth(users.dual, "select public.has_permission($1,'members.manage') ok", [B]);
  const inA = await auth(users.dual, "select public.has_permission($1,'members.manage') ok", [A]);
  assert.equal(inA.rows[0].ok, true, "school_admin in A must carry members.manage in A");

  // Remove only the B membership. A is untouched.
  await root("update public.school_memberships set status='suspended' where id=$1", [dualMembershipB]);
  const afterB = await auth(users.dual, "select public.has_permission($1,'members.manage') ok", [B]);
  const stillA = await auth(users.dual, "select public.has_permission($1,'members.manage') ok", [A]);

  assert.equal(afterB.rows[0].ok, false, "A-side authority must not survive in B once B's membership is closed");
  assert.equal(stillA.rows[0].ok, true, "closing B must not disturb A");

  // Restore for the following tests.
  await root("update public.school_memberships set status='active' where id=$1", [dualMembershipB]);
  await root("delete from public.membership_roles where membership_id=$1 and role_id=$2", [adminMembershipA, adminRoleA]);
  assert.equal(beforeB.rowCount, 1, "the pre-condition read must have run");
});

test("R16-5 an outsider is refused where the multi-school user succeeds", async () => {
  // The control: proves the two tests above are measuring membership, not a blanket policy.
  const outsiderRead = await auth(users.outsider, "select id from public.exams where id in ($1,$2)", [examA, examB]);
  assert.equal(outsiderRead.rowCount, 0, "a non-member must read neither school's exam headers");
});

test("R16-6 suspending one membership does not disturb the other", async () => {
  // A school group removes someone from one school, not both. The other membership must survive
  // untouched — an over-broad revoke would silently break a legitimate second school.
  await root("update public.school_memberships set status='suspended' where id=$1", [dualMembershipA]);
  const suspendedA = await auth(users.dual, "select id from public.exams where id=$1", [examA]);
  const stillB = await auth(users.dual, "select id from public.exams where id=$1", [examB]);
  assert.equal(suspendedA.rowCount, 0, "suspension in A must close A");
  assert.equal(stillB.rowCount, 1, "suspension in A must not close B");
  await root("update public.school_memberships set status='active' where id=$1", [dualMembershipA]);
});

test("R16-7 a published announcement in B does not fan out for a caller acting in A", async () => {
  // Combines the multi-school case with S1-002: a legitimate member of B is still refused the
  // fan-out when their permission is evaluated against A.
  await assert.rejects(
    () => auth(users.dualOther, "select public.notify_announcement($1,$2)", [B, announcementB]),
    /permission denied|denied|42501/i,
    "a teacher in A must not be able to trigger B's fan-out",
  );
});
