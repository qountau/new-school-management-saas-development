/**
 * Section 4, cycle 7 — a claim I made and then REFUTED. Kept as a test, because the property is
 * worth asserting even though the defect does not exist.
 *
 * I read `getCtx`'s permission query — `role_permissions` joined on `role_id` alone, with no
 * `rp.school_id = m.school_id` — and concluded that a user who is a teacher in school A and an
 * accountant in school B would hold `finance.view` in A. I patched it before measuring.
 *
 * The measurement says no: the schema makes the leak impossible. Both join tables carry
 * COMPOSITE foreign keys that include the school —
 *   role_permissions  (school_id, role_id) -> roles(school_id, id)
 *   membership_roles  (school_id, role_id) -> roles(school_id, id)
 * — so a membership in A can never carry a role of B (measured: the insert is refused with
 * 42501/23503), and a permission row can never point at another school's role. Roles are also
 * distinct rows per school, so the id spaces do not collide.
 *
 * Lesson recorded in the report: a query that looks unsafe is not a finding until it returns
 * something it should not. I had already written the fix when the sabotage test refused to fail.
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

// The EXACT query getCtx runs, before and after the fix, so the difference is measurable.
const permsQuery = (strict) => `
  SELECT DISTINCT p.key
  FROM public.school_memberships m
  JOIN public.membership_roles mr ON mr.membership_id = m.id
  JOIN public.role_permissions rp ON rp.role_id = mr.role_id
  JOIN public.permissions p ON p.id = rp.permission_id
  ${strict ? "AND rp.school_id = m.school_id AND mr.school_id = m.school_id" : ""} /* the hardening is defence in depth, not a fix */
  WHERE m.user_id = $1 AND m.school_id = $2 AND m.status = 'active'`;

const U = {};
let A, B;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "ownerA", "ownerB", "dual"]) {
    U[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[n], `c7-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.ownerA, `C7A ${tag}`, `c7a-${tag}`, "primary"])).rows[0].s;
  B = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.ownerB, `C7B ${tag}`, `c7b-${tag}`, "primary"])).rows[0].s;

  const roleIn = async (school, key) => (await q("select id from public.roles where school_id=$1 and key=$2", [school, key])).rows[0].id;
  // The same human: a teacher in A, an accountant (bursar) in B.
  await as(U.ownerA, "select public.add_school_member($1,$2,$3)", [A, `c7-dual.${tag}@s4.test.local`, await roleIn(A, "teacher")]);
  await as(U.ownerB, "select public.add_school_member($1,$2,$3)", [B, `c7-dual.${tag}@s4.test.local`, await roleIn(B, "accountant")]);
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const perms = async (school, strict) =>
  (await as(U.dual, permsQuery(strict), [U.dual, school])).rows.map((r) => r.key);

test("C7-1 the dual-role user really is a teacher in A and a bursar in B", async () => {
  const rolesA = (await as(U.dual, "select public.my_role_keys($1) k", [A])).rows[0].k;
  const rolesB = (await as(U.dual, "select public.my_role_keys($1) k", [B])).rows[0].k;
  assert.deepEqual(rolesA, ["teacher"]);
  assert.deepEqual(rolesB, ["accountant"]);
});

test("C7-2 the fixed query gives each school its own permissions", async () => {
  const a = await perms(A, true);
  const b = await perms(B, true);
  assert.ok(a.includes("attendance.record"), "the teacher lost a teacher permission in A");
  assert.ok(!a.includes("finance.view"), "finance.view leaked into school A");
  assert.ok(b.includes("finance.view"), "the bursar lost finance.view in B");
  assert.ok(!b.includes("attendance.record"), "a teacher permission leaked into school B");
});

test("C7-3 the unscoped query does NOT leak, because the schema forbids the row", async () => {
  // This is the assertion that refuted me. It is the important one in this file.
  const unscoped = await perms(A, false);
  assert.ok(!unscoped.includes("finance.view"),
    "the unscoped query DID leak: a membership in A carried a role of B, so the composite foreign keys are gone");
});

test("C7-3b a membership cannot be given a role from another school", async () => {
  const membership = (await q("select id, school_id from public.school_memberships where school_id=$1 limit 1", [A])).rows[0];
  const foreignRole = (await q("select id from public.roles where school_id=$1 limit 1", [B])).rows[0].id;
  await q("begin");
  try {
    await assert.rejects(
      q("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)",
        [membership.school_id, membership.id, foreignRole]),
      /foreign key|violates/,
      "a cross-school role assignment was accepted",
    );
  } finally {
    await q("rollback");
  }
});

test("C7-4 the database's own helper was never affected (RLS stayed correct)", async () => {
  // has_permission scopes on school_id, so the database always answered correctly. The leak
  // was only in the application's cached permission set.
  assert.equal((await as(U.dual, "select public.has_permission($1,'finance.view') v", [A])).rows[0].v, false);
  assert.equal((await as(U.dual, "select public.has_permission($1,'attendance.record') v", [A])).rows[0].v, true);
  assert.equal((await as(U.dual, "select public.has_permission($1,'finance.view') v", [B])).rows[0].v, true);
});
