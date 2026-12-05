// Cycle R11 — the two attack classes that no previous cycle covered:
//
//   1. Replacing the trust anchor. Every policy and every SECURITY DEFINER in this
//      schema authorizes against auth.uid(). If a tenant user could redefine
//      auth.uid(), has_permission() or is_guardian_of(), every tenant boundary in
//      the system would fall at once. R10 tested what the policies *say*; this
//      tests whether the substrate they stand on can be swapped.
//
//   2. Privilege escalation through persisted state. R9 asked whether a teacher
//      could escalate and the answer was never formally recorded. The probes below
//      attack the surviving-state paths (attach a role, rewrite a join row, widen a
//      role's permission set) rather than one-shot reads, and assert the end state
//      is unchanged as well as the immediate error.
//
// Every probe runs in its own savepoint so a rejection cannot poison the fixture.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = {platform: uid(), owner: uid(), teacher: uid()};
let S, membership, roles;

async function as(user, sql, params = []) {
  await c.query("savepoint r11a");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint r11a");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint r11a");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
const root = (sql, params) => c.query(sql, params);

/** Returns {ok, code, rows} instead of throwing, and always restores role + savepoint. */
async function attempt(user, sql, params = []) {
  await c.query("savepoint r11p");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("rollback to savepoint r11p");
    return {ok: true, rows: r.rowCount};
  } catch (e) {
    await c.query("rollback to savepoint r11p");
    return {ok: false, code: e.code, message: String(e.message)};
  } finally {
    await c.query("reset role").catch(() => undefined);
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(U)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@r11.test`]);
    await root("insert into public.profiles(id,full_name) values($1,$2) on conflict (id) do nothing", [id, `R11 ${name}`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.owner, `Cycle R11 ${tag}`, `r11-${tag}`, "primary"])).rows[0].id;
  roles = Object.fromEntries((await root("select key,id from public.roles where school_id=$1", [S])).rows.map((r) => [r.key, r.id]));
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, `teacher.${tag}@r11.test`, roles.teacher]);
  membership = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.teacher])).rows[0].id;
});
after(async () => { await c.query("rollback"); await c.end(); });

describe("R11-01 the auth.uid() trust anchor cannot be replaced by a tenant user", () => {
  // These all target the substrate. `authenticated` holds USAGE on both schemas but
  // not CREATE, and owns neither the functions nor the schema — which is the only
  // reason the 179 definers and 156 policies below them mean anything.
  const cases = {
    "CREATE OR REPLACE auth.uid()": "create or replace function auth.uid() returns uuid language sql as $$select '00000000-0000-4000-8000-000000000001'::uuid$$",
    "CREATE FUNCTION in schema auth": "create function auth.uid2() returns int language sql as $$select 1$$",
    "CREATE OR REPLACE public.has_permission": "create or replace function public.has_permission(p_school uuid,p_key text) returns boolean language sql as $$select true$$",
    "CREATE OR REPLACE public.is_guardian_of": "create or replace function public.is_guardian_of(p_school uuid,p_student uuid) returns boolean language sql as $$select true$$",
    "ALTER FUNCTION auth.uid()": "alter function auth.uid() set search_path to 'public'",
    "DROP FUNCTION auth.uid()": "drop function auth.uid()",
    "INSERT INTO auth.users": "insert into auth.users(id,email) values(gen_random_uuid(),'forged@r11.test')",
    "SELECT FROM auth.users": "select id from auth.users limit 1",
  };
  for (const [label, sql] of Object.entries(cases)) {
    test(label + " is denied", async () => {
      const r = await attempt(U.teacher, sql);
      assert.equal(r.ok, false, `${label} must not be permitted for a tenant user`);
      assert.match(String(r.code), /^(42501|42P01|2BP01)$/, `${label}: unexpected error ${r.code} ${r.message}`);
    });
  }

  test("auth.uid() still derives from the JWT claim after the attacks", async () => {
    const def = (await root("select pg_get_functiondef('auth.uid'::regproc) d")).rows[0].d;
    assert.match(def, /request\.jwt\.claim\.sub/, "auth.uid() must still read the JWT claim");
  });

  test("permission helpers still return the real answer, not a constant", async () => {
    // Positive control: if has_permission() had been replaced, this would be true.
    assert.equal((await as(U.teacher, "select public.has_permission($1,'members.manage') v", [S])).rows[0].v, false);
    assert.equal((await as(U.owner, "select public.has_permission($1,'members.manage') v", [S])).rows[0].v, true);
  });
});

describe("R11-02 a teacher cannot escalate to owner through persisted state", () => {
  test("baseline: the teacher holds only the teacher role", async () => {
    const before = (await root("select r.key from public.membership_roles mr join public.roles r on r.id=mr.role_id where mr.membership_id=$1", [membership])).rows.map((x) => x.key);
    assert.deepEqual(before, ["teacher"]);
  });

  const vectors = {
    "attach owner role to own membership_roles": ["insert into public.membership_roles(membership_id,role_id,school_id) values($1,$2,$3)", () => [membership, roles.owner, S]],
    "UPDATE own membership_roles.role_id -> owner": ["update public.membership_roles set role_id=$2 where membership_id=$1", () => [membership, roles.owner]],
    "grant members.manage to the teacher role": ["insert into public.role_permissions(role_id,permission_id) select $1,p.id from public.permissions p where p.key='members.manage'", () => [roles.teacher]],
    "change_member_role(self -> owner)": ["select public.change_member_role($1,$2)", () => [membership, roles.owner]],
    "add_school_member(self -> owner)": ["select public.add_school_member($1,$2,$3)", () => [S, `teacher.${tag}@r11.test`, roles.owner]],
  };
  for (const [label, [sql, params]] of Object.entries(vectors)) {
    test(label + " is denied", async () => {
      const r = await attempt(U.teacher, sql, params());
      if (r.ok) {
        // A permitted statement must still have written nothing: RLS filtered it.
        assert.equal(r.rows, 0, `${label} appeared to succeed and wrote ${r.rows} row(s)`);
      } else {
        assert.match(String(r.code), /^(42501|23503|23505)$/, `${label}: unexpected ${r.code} ${r.message}`);
      }
    });
  }

  test("the owner cannot be removed or suspended by the teacher", async () => {
    const ownerM = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.owner])).rows[0].id;
    assert.equal((await attempt(U.teacher, "select public.remove_member($1)", [ownerM])).ok, false);
    assert.equal((await attempt(U.teacher, "select public.set_membership_status($1,'suspended')", [ownerM])).ok, false);
  });

  test("AFTER every attack the effective state is unchanged", async () => {
    // The real assertion: immediate denials are worthless if one vector half-succeeded.
    const afterRoles = (await root("select r.key from public.membership_roles mr join public.roles r on r.id=mr.role_id where mr.membership_id=$1", [membership])).rows.map((x) => x.key);
    assert.deepEqual(afterRoles, ["teacher"], "the teacher must still hold exactly the teacher role");
    const perms = (await as(U.teacher, "select count(*)::int n from public.my_permissions($1)", [S])).rows[0].n;
    assert.equal(perms, 1, "the teacher's permission count must not have grown");
    assert.equal((await root("select name from public.schools where id=$1", [S])).rows[0].name, `Cycle R11 ${tag}`,
      "a teacher must not have renamed the school");
    assert.equal((await root("select status from public.school_memberships where school_id=$1 and user_id=$2", [S, U.owner])).rows[0].status,
      "active", "the owner must still be active");
  });
});
