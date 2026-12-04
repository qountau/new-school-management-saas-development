// Cycle R8 regressions — the staff-invite capability must not be readable by
// every member, and requesting a staff role must not reserve an administrative
// one.
//
// Pre-fix behaviour is quoted above each test. Both defects were reproduced in
// rolled-back transactions against the schema at migration 042.
//
// Root cause (S1-024): `public.schools` was protected by a single row-level
// policy, `schools_select_member`, with `using (is_school_member(id))`. RLS is
// row-level, so it could not hide the `invite_code` column — the capability that
// `request_staff_registration(p_invite_code,...)` treats as its only credential.
// Every member of a school, down to a permission-free parent, could read it, and
// any outsider who obtained it could file a staff-registration request for
// `headmaster` or `school_admin` (S1-025). The fix moves the capability to
// `public.school_staff_invite_codes`, which no authenticated role may read.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = {platform: uid(), owner: uid(), parent: uid(), outsider: uid(), accountant: uid(), later: uid()};
let A, parentMembership;

async function as(role, user, sql, params = []) {
  await c.query("savepoint cycle_r8");
  try {
    await c.query(`set local role ${role}`);
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint cycle_r8");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint cycle_r8");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const root = (sql, params) => c.query(sql, params);

before(async () => {
  await c.connect();
  await c.query("begin");
  await root("insert into public.system_settings(key,value) values('online_payments_enabled','on') on conflict (key) do update set value='on'");
  for (const [name, id] of Object.entries(U)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@r8.test`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.owner, `Cycle R8 ${tag}`, `r8-${tag}`, "primary"])).rows[0].id;

  const roles = Object.fromEntries((await root("select key,id from public.roles where school_id=$1", [A])).rows.map((r) => [r.key, r.id]));
  // A permission-free parent: the lowest-privilege member a school can have.
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `parent.${tag}@r8.test`, roles.parent]);
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `accountant.${tag}@r8.test`, roles.accountant]);
  parentMembership = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.parent])).rows[0].id;
});
after(async () => { await c.query("rollback"); await c.end(); });

describe("R8-01 the staff invite code is not readable by ordinary members", () => {
  // PRE-FIX: `select invite_code from public.schools where id=<own school>` as a
  // permission-free parent returned 1 row and the code value (e.g. '71D0670BDB0D').
  test("the capability table is unreadable to every authenticated caller", async () => {
    // The column no longer exists on the member-visible row...
    await assert.rejects(
      auth(U.parent, "select invite_code from public.schools where id=$1", [A]),
      (e) => e.code === "42703",
    );
    // ...and the table that now holds it grants nothing to authenticated at all.
    for (const [who, id] of [["parent", U.parent], ["accountant", U.accountant], ["owner", U.owner], ["outsider", U.outsider]]) {
      await assert.rejects(
        auth(id, "select code from public.school_staff_invite_codes where school_id=$1", [A]),
        (e) => e.code === "42501",
        `${who} must not read the capability table directly`,
      );
    }
  });

  test("an accountant cannot obtain it through the helper either", async () => {
    await assert.rejects(
      auth(U.accountant, "select public.my_school_invite_code($1)", [A]),
      (e) => e.code === "42501",
    );
  });

  test("settings.manage holders still get the code through the scoped helper", async () => {
    // The settings page reads it through my_school_invite_code(), so the widget
    // keeps working without a broad column grant.
    const code = (await auth(U.owner, "select public.my_school_invite_code($1) c", [A])).rows[0].c;
    assert.ok(code, "the owner must still be able to display the invite code");
    assert.equal(code.length, 12);
    // It is not a back door for everyone else.
    for (const [who, id] of [["parent", U.parent], ["accountant", U.accountant], ["outsider", U.outsider]]) {
      await assert.rejects(auth(id, "select public.my_school_invite_code($1)", [A]),
        (e) => e.code === "42501", `${who} must not read the invite code`);
    }
  });

  test("ordinary school columns remain readable to members", async () => {
    // The narrow column grant must not break normal school display.
    const row = (await auth(U.parent, "select name, slug, school_type, region from public.schools where id=$1", [A])).rows[0];
    assert.ok(row?.name);
    assert.equal((await auth(U.parent, "select id from public.schools")).rowCount, 1, "own school only");
  });

  test("an outsider cannot read the code at all", async () => {
    await assert.rejects(
      auth(U.outsider, "select public.my_school_invite_code($1)", [A]),
      (e) => e.code === "42501",
    );
    await assert.rejects(
      auth(U.outsider, "select code from public.school_staff_invite_codes where school_id=$1", [A]),
      (e) => e.code === "42501",
    );
    assert.equal((await auth(U.outsider, "select id from public.schools where id=$1", [A])).rowCount, 0);
  });
});

describe("R8-02 an invite code cannot reserve an administrative staff role", () => {
  // PRE-FIX: an unrelated signed-in user holding the code filed
  // request_staff_registration(..., 'headmaster'), the owner approved it, and the
  // account received 23 permissions including members.manage, staff.manage and
  // finance.approve_refund.
  test("headmaster and school_admin cannot be requested with a bare invite code", async () => {
    const code = (await auth(U.owner, "select public.my_school_invite_code($1) c", [A])).rows[0].c;
    for (const role of ["headmaster", "school_admin"]) {
      await assert.rejects(
        auth(U.outsider, "select public.request_staff_registration($1,'Mallory Intruder','+255700000999',$2)", [code, role]),
        (e) => e.code === "42501",
        `${role} must not be self-requestable`,
      );
    }
    assert.equal((await root("select count(*)::int n from public.staff_registration_requests where school_id=$1", [A])).rows[0].n, 0,
      "no request row may be created by the refused attempts");
  });

  test("routine staff roles are still self-requestable and still need approval", async () => {
    const code = (await auth(U.owner, "select public.my_school_invite_code($1) c", [A])).rows[0].c;
    const req = (await auth(U.outsider,
      "select public.request_staff_registration($1,'Wanjiru Teacher','+255700000998','teacher') r", [code])).rows[0].r;
    const row = (await root("select requested_role,status from public.staff_registration_requests where id=$1", [req])).rows[0];
    assert.equal(row.requested_role, "teacher");
    assert.equal(row.status, "pending", "a request alone never grants access");

    // The applicant gains nothing until an owner/admin reviews it.
    assert.equal((await auth(U.outsider, "select id from public.school_memberships where school_id=$1", [A])).rowCount, 0);
    assert.deepEqual((await auth(U.outsider, "select public.my_permissions($1) p", [A])).rows[0].p, []);
  });
});

describe("R8-03 a leaked code can finally be revoked", () => {
  // Before this cycle there was no rotation function and no rotation UI, so a
  // code that leaked (which S1-024 made trivial) stayed valid for the life of
  // the school.
  test("rotation invalidates the old code, and old code cannot reserve an admin role", async () => {
    const before = (await auth(U.owner, "select public.my_school_invite_code($1) c", [A])).rows[0].c;
    const rotated = (await auth(U.owner, "select public.rotate_school_invite_code($1) c", [A])).rows[0].c;
    assert.notEqual(rotated, before, "rotation must issue a new code");
    assert.match(rotated, /^[A-F0-9]{12}$/);

    // The old code no longer resolves to the school.
    await assert.rejects(
      auth(U.later, "select public.request_staff_registration($1,'Stale Code','+255700000997','teacher')", [before]),
      (e) => e.code === "P0002",
    );
    // The new one still works for routine roles — rotation must not break onboarding.
    const req = (await auth(U.later, "select public.request_staff_registration($1,'New Code','+255700000996','teacher') r", [rotated]))
      .rows[0].r;
    assert.ok(req);
  });

  test("only settings.manage holders can rotate, and rotation is audited", async () => {
    for (const [who, id] of [["parent", U.parent], ["accountant", U.accountant], ["outsider", U.outsider]]) {
      await assert.rejects(auth(id, "select public.rotate_school_invite_code($1)", [A]),
        (e) => e.code === "42501", `${who} must not rotate the invite code`);
    }
    const audited = (await root(
      "select count(*)::int n from public.audit_logs where school_id=$1 and action='school.invite_code.rotated'", [A])).rows[0].n;
    assert.ok(audited >= 1, "rotation must leave an audit trail");
  });
});
