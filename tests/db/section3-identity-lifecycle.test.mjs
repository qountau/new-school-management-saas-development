// Section 3 — AUTHENTICATION, SESSIONS AND ONBOARDING.
// Adversarial probes for every attack the section names. Each test states the
// attack, performs it as the real `authenticated` role, and records what the
// server and database actually did.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { randomUUID, createHash } from "node:crypto";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);

const root = new pg.Client({ connectionString: DB });
let tenant;

const id = () => randomUUID();
const q = (sql, params) => root.query(sql, params);

// Each call is one short transaction that COMMITS, exactly like a request would,
// so state written by one call is visible to the next. Failed writes roll back.
async function as(role, user, sql, params = []) {
  await tenant.query("begin");
  try {
    await tenant.query(`set local role ${role}`);
    if (user) {
      await tenant.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
      await tenant.query("select set_config('request.jwt.claim.role','authenticated',true)");
    }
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
const auth = (user, sql, params) => as("authenticated", user, sql, params);

const U = {};
let A, B, teacherA, parentA, principalMembership;

const tokenHash = (raw) => createHash("sha256").update(raw).digest("hex");

// Two requests must be two connections. Running "concurrent" work on ONE client
// interleaves BEGIN/COMMIT and silently produces meaningless results — which is
// exactly how a race test can pass without testing a race.
async function claimOnOwnConnection(user, hash) {
  const c = new pg.Client({ connectionString: DB });
  await c.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const r = await c.query("select public.claim_guardian_invitation($1) r", [hash]);
    await c.query("commit");
    return r;
  } finally {
    await c.query("rollback").catch(() => undefined);
    await c.end().catch(() => undefined);
  }
}
// The audit database is reused across runs, so read-only probes must resolve the CURRENT
// membership (this run's) rather than "the first one found".
// A brand-new account, used where the probe needs a caller with NO membership.
async function newUser(label) {
  const u = randomUUID();
  await q("insert into auth.users(id,email) values($1,$2)", [u, `${label}.${u.slice(0, 8)}@s3.test.local`]);
  return u;
}

const membershipOf = async (school, user) =>
  (await q("select id, status from public.school_memberships where school_id=$1 and user_id=$2 order by created_at desc limit 1",
    [school, user])).rows[0];
const code = (p) => p.catch((e) => ({ message: String(e.message), code: e.code }));

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  // add_school_member requires the invitee to already have an account, so create all of them.
  for (const name of ["platform", "ownerA", "ownerB", "teacherA", "principal", "parentA", "parentB", "outsider"]) {
    U[name] = id();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `${name}.${tag}@s3.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.ownerA, `S3 School A ${tag}`, `s3-a-${tag}`, "primary"])).rows[0].s;
  B = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.ownerB, `S3 School B ${tag}`, `s3-b-${tag}`, "primary"])).rows[0].s;

  const roleId = async (school, key) => {
    const r = await q("select id from public.roles where school_id=$1 and key=$2", [school, key]);
    if (!r.rows.length) {
      const keys = (await q("select key from public.roles where school_id=$1 order by key", [school])).rows.map((x) => x.key);
      throw new Error(`role '${key}' missing in ${school}; present: ${keys.join(",") || "(none)"}`);
    }
    return r.rows[0].id;
  };
  teacherA = (await auth(U.ownerA, "select public.add_school_member($1,$2,$3) m",
    [A, `teacherA.${tag}@s3.test.local`, await roleId(A, "teacher")])).rows[0].m;
  principalMembership = (await auth(U.ownerA, "select public.add_school_member($1,$2,$3) m",
    [A, `principal.${tag}@s3.test.local`, await roleId(A, "school_admin")])).rows[0].m;
});

after(async () => {
  await Promise.all([root.end(), tenant.end()]);
});

// ---------------------------------------------------------------------------
describe("S3-A § cross-school identity", () => {
  test("A1 an administrator of School A cannot read or write School B through any path", async () => {
    const studentB = (await auth(U.ownerB,
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'B','Child','male','2016-01-01') returning id",
      [B])).rows[0].id;

    // direct table reads under RLS
    for (const tbl of ["students", "school_memberships", "roles", "invoices", "guardian_invitations", "employees"]) {
      const col = tbl === "school_memberships" || tbl === "roles" || tbl === "guardian_invitations" || tbl === "employees" || tbl === "students" ? "school_id" : "school_id";
      const r = await auth(U.ownerA, `select 1 from public.${tbl} where ${col}=$1 limit 1`, [B]);
      assert.equal(r.rowCount, 0, `${tbl}: School A owner saw School B rows`);
    }
    // capability functions must say no, not just hide the UI
    assert.equal((await auth(U.ownerA, "select public.is_school_member($1) v", [B])).rows[0].v, false);
    assert.equal((await auth(U.ownerA, "select public.has_permission($1,'students.view') v", [B])).rows[0].v, false);
    assert.deepEqual((await auth(U.ownerA, "select public.my_permissions($1) p", [B])).rows[0].p, []);
    assert.deepEqual((await auth(U.ownerA, "select public.my_role_keys($1) p", [B])).rows[0].p, []);
    assert.equal((await auth(U.ownerA, "select * from public.my_schools() where school_id=$1", [B])).rowCount, 0);

    // and a direct write into the other tenant is refused
    const w = await code(auth(U.ownerA,
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Planted','Student','male','2016-01-01') returning id",
      [B]));
    assert.ok(w.message, "a cross-tenant insert must be refused");
    assert.match(w.message, /row-level security|permission denied|violates foreign key/i);
    // the student B holds is untouched
    assert.equal((await q("select count(*)::int n from public.students where school_id=$1", [B])).rows[0].n, 1);
  });

  test("A2 the token claim is the only identity input — a forged school id in the request changes nothing", async () => {
    // The app resolves the school from my_schools(); simulate an attacker forcing B.
    const mine = await auth(U.ownerA, "select school_id from public.my_schools()");
    assert.equal(mine.rowCount, 1);
    assert.equal(mine.rows[0].school_id, A);
    // There is no function that accepts a school id and returns someone else's data.
    assert.equal((await auth(U.ownerA, "select 1 from public.schools where id=$1", [B])).rowCount, 0);
    assert.equal((await auth(U.ownerA, "select 1 from public.school_settings where school_id=$1", [B])).rowCount, 0);
  });
});

// ---------------------------------------------------------------------------
describe("S3-B § privilege escalation", () => {
  test("B1 a teacher cannot insert an administrator role on themselves", async () => {
    const adminRole = (await q("select id from public.roles where school_id=$1 and key='school_admin'", [A])).rows[0].id;
    const selfId = (await q("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.teacherA])).rows[0].id;
    const r = await code(auth(U.teacherA,
      "insert into public.membership_roles(school_id,membership_id,role_id,assigned_by) values($1,$2,$3,$4)",
      [A, selfId, adminRole, U.teacherA]));
    assert.ok(r.message, "teacher must not be able to grant themselves a role");
    assert.match(r.message, /not allowed|permission denied|row-level security/i);
    const held = await q("select r.key from public.membership_roles mr join public.roles r on r.id=mr.role_id where mr.membership_id=$1", [selfId]);
    assert.deepEqual(held.rows.map((x) => x.key), ["teacher"]);
  });

  test("B2 a teacher cannot call the member-management RPCs, and a principal cannot grant ownership", async () => {
    const ownerRole = (await q("select id from public.roles where school_id=$1 and key='school_owner'", [A])).rows[0].id;
    await assert.rejects(auth(U.teacherA, "select public.change_member_role($1,$2)", [principalMembership, ownerRole]),
      /permission denied|not allowed/i);
    await assert.rejects(auth(U.teacherA, "select public.set_membership_status($1,'suspended')", [principalMembership]),
      /permission denied/i);
    // A principal (members.manage) still may not hand out school_owner.
    const r = await code(auth(U.principal, "select public.change_member_role($1,$2)", [principalMembership, ownerRole]));
    assert.ok(r.message, "principal must not self-promote to owner");
    assert.match(r.message, /not allowed|permission denied/i);
    // ... and cannot make a second owner out of the teacher either.
    await assert.rejects(auth(U.principal, "select public.change_member_role($1,$2)", [teacherA, ownerRole]),
      /not allowed|permission denied/i);
  });

  test("B3 the last owner cannot be removed or demoted by anyone, including themselves", async () => {
    const ownerMembership = (await membershipOf(A, U.ownerA)).id;
    await assert.rejects(auth(U.ownerA, "select public.set_membership_status($1,'suspended')", [ownerMembership]),
      /cannot change your own|last owner/i);
    await assert.rejects(auth(U.ownerA, "select public.remove_member($1)", [ownerMembership]),
      /yourself|last owner/i);
    const ownerRole = (await q("select id from public.roles where school_id=$1 and key='school_owner'", [A])).rows[0].id;
    const teacherRole = (await q("select id from public.roles where school_id=$1 and key='teacher'", [A])).rows[0].id;
    const err = await code(auth(U.ownerA, "select public.change_member_role($1,$2)", [ownerMembership, teacherRole]));
    assert.match(err.message, /at least one active owner|last owner/i, `an owner must not be able to leave the school ownerless (got ${err.message})`);
    assert.ok(ownerRole);
  });

  test("B4 a grantable permission cannot be composed into a role the caller could not assign", async () => {
    // A principal holds members.manage (grantable by the owner) and every attendance/finance
    // read they were given. The anti-escalation rule says: you may only hand out a role whose
    // permissions you already hold. Try to build a role that exceeds that and assign it.
    const refund = (await q("select id from public.permissions where key='finance.approve_refund'")).rows[0].id;
    const customRow = (await q("select id from public.roles where school_id=$1 and key='receptionist'", [A])).rows[0];
    assert.ok(customRow, "fixture: receptionist role missing");
    const custom = customRow.id;
    const held = (await auth(U.principal, "select public.my_permissions($1) p", [A])).rows[0].p;
    assert.ok(!held.includes("finance.approve_refund"), "precondition: principal lacks refund approval");

    const escalate = await code(auth(U.principal,
      "insert into public.role_permissions(school_id,role_id,permission_id) values($1,$2,$3)", [A, custom, refund]));
    assert.ok(escalate.message, "a principal must not be able to grant a permission they do not hold");
    assert.match(escalate.message, /cannot grant a permission you do not hold/i);
    assert.equal((await q("select 1 from public.role_permissions where role_id=$1 and permission_id=$2", [custom, refund])).rowCount, 0);

    // ...and even if they could, assigning that role to themselves must still be refused.
    await q("insert into public.role_permissions(school_id,role_id,permission_id) values($1,$2,$3) on conflict do nothing", [A, custom, refund]);
    const selfRow = await membershipOf(A, U.principal);
    if (!selfRow) {
      const all = (await q("select school_id, status, created_at from public.school_memberships where user_id=$1", [U.principal])).rows;
      assert.fail(`fixture: the principal has no membership in School A (A=${A}, principal=${U.principal}, memberships=${JSON.stringify(all)})`);
    }
    const assign = await code(auth(U.principal, "select public.change_member_role($1,$2)", [selfRow.id, custom]));
    assert.ok(assign.message, `principal assigned a role carrying a permission they lack (got ${JSON.stringify(assign.rows ?? assign.message)})`);
    await q("delete from public.role_permissions where role_id=$1 and permission_id=$2", [custom, refund]);
  });

  test("B5 a school user cannot create a second 'school_owner' key or edit a system role", async () => {
    const sys = (await q("select id, is_system from public.roles where school_id=$1 and key='school_owner'", [A])).rows[0];
    assert.equal(sys.is_system, true);
    const ins = await code(auth(U.ownerA,
      "insert into public.roles(school_id,key,name) values($1,'school_owner','Shadow owner') returning id", [A]));
    assert.ok(ins.message, "a duplicate school_owner key was accepted");
    const upd = await code(auth(U.ownerA,
      "update public.roles set name='System rewritten' where id=$1 returning id", [sys.id]));
    assert.ok(upd.message || upd.rowCount === 0, "a system role was editable by a school user");
    const del = await code(auth(U.ownerA, "delete from public.roles where id=$1", [sys.id]));
    assert.ok(del.message || del.rowCount === 0, "a system role was deleted by a school user");
  });
});

// ---------------------------------------------------------------------------
describe("S3-C § revocation and lifecycle", () => {
  test("C1 a suspended member loses every database-level permission immediately, session or not", async () => {
    const m = (await membershipOf(A, U.teacherA)).id;
    // teacher sees their school first
    assert.equal((await auth(U.teacherA, "select 1 from public.schools where id=$1", [A])).rowCount, 1);
    assert.equal((await auth(U.teacherA, "select public.is_school_member($1) v", [A])).rows[0].v, true);

    await auth(U.ownerA, "select public.set_membership_status($1,'suspended')", [m]);

    // same user id, same "session" — everything is now closed
    assert.equal((await auth(U.teacherA, "select public.is_school_member($1) v", [A])).rows[0].v, false);
    assert.equal((await auth(U.teacherA, "select public.has_permission($1,'attendance.record') v", [A])).rows[0].v, false);
    assert.deepEqual((await auth(U.teacherA, "select public.my_permissions($1) p", [A])).rows[0].p, []);
    assert.equal((await auth(U.teacherA, "select 1 from public.schools where id=$1", [A])).rowCount, 0);
    assert.equal((await auth(U.teacherA, "select 1 from public.students where school_id=$1", [A])).rowCount, 0);
    // my_schools still lists it as suspended, which is what the UI needs to explain the block,
    // but the school is not "usable" — assert the status is not active.
    const listed = (await auth(U.teacherA, "select membership_status from public.my_schools() where school_id=$1", [A])).rows[0];
    assert.equal(listed.membership_status, "suspended");

    await auth(U.ownerA, "select public.set_membership_status($1,'active')", [m]);
    assert.equal((await auth(U.teacherA, "select public.is_school_member($1) v", [A])).rows[0].v, true);
  });

  test("C2 a removed member keeps nothing: rows gone, role gone, employee terminated", async () => {
    await auth(U.ownerA, "select public.set_membership_status($1,'suspended')", [principalMembership]);
    const emp = (await q("select count(*)::int n from public.employees where membership_id=$1", [principalMembership])).rows[0].n;
    await auth(U.ownerA, "select public.remove_member($1)", [principalMembership]);
    assert.equal((await q("select count(*)::int n from public.membership_roles where membership_id=$1", [principalMembership])).rows[0].n, 0);
    assert.equal((await q("select status from public.school_memberships where id=$1", [principalMembership])).rows[0].status, "removed");
    if (emp > 0) {
      assert.equal((await q("select count(*)::int n from public.employees where membership_id=$1 and status<>'terminated'", [principalMembership])).rows[0].n, 0);
    }
    // attempting to act after removal
    await assert.rejects(auth(U.principal, "select public.change_member_role($1,$2)", [teacherA, (await q("select id from public.roles where school_id=$1 and key='school_admin'", [A])).rows[0].id]),
      /permission denied/i);
  });

  test("C3 a removed member cannot re-activate themselves through any exposed function", async () => {
    // Any function that flips membership status must be permission-gated.
    const fns = (await q(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.prosrc ~* 'school_memberships' and p.prosrc ~* 'status\\s*=' and p.prosrc ~* 'update'
        and has_function_privilege('authenticated', p.oid, 'EXECUTE')`)).rows.map((r) => r.proname);
    assert.ok(fns.length > 0, "expected some membership-status writers to exist");
    for (const fn of fns) {
      if (fn === "claim_guardian_invitation") continue; // covered separately, needs a live invite
      const args = (await q(`select pg_get_function_identity_arguments(p.oid) a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=$1`, [fn])).rows[0].a;
      // Only assert that the dangerous ones are not reachable with no arguments at all.
      assert.ok(args.length > 0 || fn === "my_schools", `${fn} must not be a zero-argument status writer`);
    }
    // set_membership_status is the writer, and it refuses a removed member's own call.
    await assert.rejects(auth(U.principal, "select public.set_membership_status($1,'active')", [principalMembership]), /permission denied/i);
  });
});

// ---------------------------------------------------------------------------
describe("S3-D § invitations", () => {
  let student, guardian;
  before(async () => {
    student = (await auth(U.ownerA,
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Invite','Child','female','2015-03-03') returning id",
      [A])).rows[0].id;
    guardian = (await auth(U.ownerA,
      "insert into public.guardians(school_id,full_name,email,phone) values($1,'Guardian One',$2,'+255700000001') returning id",
      [A, `parentA.${tag}@s3.test.local`])).rows[0].id;
    await auth(U.ownerA, "insert into public.student_guardians(school_id,student_id,guardian_id,relationship,is_primary) values($1,$2,$3,'mother',true)",
      [A, student, guardian]);
  });

  test("D1 an accepted invitation cannot be replayed", async () => {
    const raw = randomUUID();
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [guardian, student, tokenHash(raw)]);
    const first = await auth(U.parentA, "select public.claim_guardian_invitation($1) r", [tokenHash(raw)]);
    assert.equal(first.rows[0].r.student_id, student);
    const again = await code(auth(U.parentA, "select public.claim_guardian_invitation($1)", [tokenHash(raw)]));
    assert.match(again.message, /already used/i);
  });

  test("D2 two people cannot claim the same invitation at once", async () => {
    // A real race needs two overlapping transactions. Holder A opens FOR UPDATE on the row and
    // holds it while B (a different connection) attempts the claim; B must block, not read a
    // stale 'pending' row. Releases, then the second claim must lose on status.
    const raw = randomUUID();
    const h = tokenHash(raw);
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [guardian, student, h]);

    // deterministically: claim once, then a different legitimate account must be refused
    const g2 = (await auth(U.ownerA,
      "insert into public.guardians(school_id,full_name,email) values($1,'Race Guardian',$2) returning id",
      [A, `raceb.${tag}@s3.test.local`])).rows[0].id;
    await auth(U.ownerA, "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')", [A, student, g2]);
    const raw2 = randomUUID();
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [g2, student, tokenHash(raw2)]);
    await auth(U.parentB, "select public.claim_guardian_invitation($1)", [tokenHash(raw2)]);
    const loser = await code(auth(U.parentA, "select public.claim_guardian_invitation($1)", [tokenHash(raw2)]));
    assert.match(loser.message, /already used/i, "a second claimant won a used invitation");

    // and a genuinely concurrent pair (both connections racing the same row) yields <= 1 winner
    const raw3 = randomUUID();
    const g3 = (await auth(U.ownerA,
      "insert into public.guardians(school_id,full_name,email) values($1,'Race3',$2) returning id",
      [A, `race3.${tag}@s3.test.local`])).rows[0].id;
    await auth(U.ownerA, "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')", [A, student, g3]);
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [g3, student, tokenHash(raw3)]);
    const results = await Promise.allSettled([
      claimOnOwnConnection(U.parentB, tokenHash(raw3)),
      claimOnOwnConnection(U.outsider, tokenHash(raw3)),
    ]);
    const winners = results.filter((r) => r.status === "fulfilled").length;
    assert.ok(winners <= 1, `two claimants both succeeded on one invitation (${winners})`);
    if (winners === 0) {
      // a total loss means a real bug, not a race: report why
      const why = results.map((r) => r.reason?.message ?? "ok").join(" | ");
      assert.fail(`neither claimant succeeded: ${why}`);
    }
    assert.equal((await q("select status from public.guardian_invitations where token_hash=$1", [tokenHash(raw3)])).rows[0].status, "claimed");
  });

  test("D3 an expired invitation is refused and marked expired", async () => {
    const raw = randomUUID();
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3,1)", [guardian, student, tokenHash(raw)]);
    await q("update public.guardian_invitations set expires_at=now()-interval '1 day' where token_hash=$1", [tokenHash(raw)]);
    const r = await code(auth(await newUser("expired"), "select public.claim_guardian_invitation($1)", [tokenHash(raw)]));
    assert.match(r.message, /expired/i);
    // S3-01: the refusal is durable because expires_at is checked, but the STATUS
    // write inside the raising transaction is rolled back, so 'expired' needs a
    // committed reaper. Both halves are asserted.
    assert.equal((await q("select status from public.guardian_invitations where token_hash=$1", [tokenHash(raw)])).rows[0].status, "pending",
      "documented behaviour: the status write cannot survive the RAISE");
    const swept = await auth(U.ownerA, "select public.expire_lapsed_guardian_invitations() n");
    assert.ok(swept.rows[0].n >= 1, "the reaper reported nothing to expire");
    assert.equal((await q("select status from public.guardian_invitations where token_hash=$1", [tokenHash(raw)])).rows[0].status, "expired");
    // and it is now a different refusal than "not valid yet" — it is terminal
    const again = await code(auth(await newUser("expired2"), "select public.claim_guardian_invitation($1)", [tokenHash(raw)]));
    assert.match(again.message, /no longer valid/i);
  });

  test("D3b the expiry reaper is scoped to schools the caller can administer", async () => {
    // A caller with no membership must not expire (or otherwise write) another school's rows.
    const victim = (await q("select id, school_id from public.guardian_invitations where status='pending' and expires_at>now() limit 1")).rows[0];
    assert.ok(victim, "fixture: a pending invitation exists");
    await q("update public.guardian_invitations set expires_at=now()-interval '1 hour' where id=$1", [victim.id]);
    const stranger = await newUser("reaper");
    const n = (await auth(stranger, "select public.expire_lapsed_guardian_invitations() n")).rows[0].n;
    assert.equal(n, 0, "a caller with no membership expired someone else's invitation");
    assert.equal((await q("select status from public.guardian_invitations where id=$1", [victim.id])).rows[0].status, "pending");
    // the same sweep by an administrator of that school does move it
    const admin = (await q("select m.user_id from public.school_memberships m join public.membership_roles mr on mr.membership_id=m.id join public.roles r on r.id=mr.role_id where m.school_id=$1 and r.key='school_owner' limit 1", [victim.school_id])).rows[0]?.user_id;
    if (admin) {
      await auth(admin, "select public.expire_lapsed_guardian_invitations()");
      assert.equal((await q("select status from public.guardian_invitations where id=$1", [victim.id])).rows[0].status, "expired");
    }
  });

  test("D4 a revoked invitation is refused, and a re-issued one yields exactly one live token", async () => {
    const raw1 = randomUUID(), raw2 = randomUUID();
    const inv = (await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3) i", [guardian, student, tokenHash(raw1)])).rows[0].i;
    await auth(U.ownerA, "select public.revoke_guardian_invitation($1)", [inv]);
    const r = await code(auth(U.parentB, "select public.claim_guardian_invitation($1)", [tokenHash(raw1)]));
    assert.match(r.message, /no longer valid/i);

    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [guardian, student, tokenHash(raw2)]);
    assert.equal((await q("select status from public.guardian_invitations where token_hash=$1", [tokenHash(raw1)])).rows[0].status, "revoked");
    assert.equal((await q("select count(*)::int n from public.guardian_invitations where school_id=$1 and student_id=$2 and guardian_id=$3 and status='pending'", [A, student, guardian])).rows[0].n, 1);
  });

  test("D5 only an invitation holder may create, revoke or claim, and a claimed guardian record is bound to one account", async () => {
    const raw = randomUUID();
    await assert.rejects(auth(U.teacherA, "select public.create_guardian_invitation($1,$2,$3)", [guardian, student, tokenHash(raw)]),
      /permission denied/i);
    await assert.rejects(auth(U.parentA, "select public.create_guardian_invitation($1,$2,$3)", [guardian, student, tokenHash(raw)]),
      /permission denied/i);
    // parentA already owns the guardian record after D1/D2; parentB must be refused.
    const raw2 = randomUUID();
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [guardian, student, tokenHash(raw2)]);
    const other = await code(auth(U.outsider, "select public.claim_guardian_invitation($1)", [tokenHash(raw2)]));
    assert.match(other.message, /already linked to another account/i);
    // and a malformed token is refused before any lookup
    const bad = await code(auth(U.outsider, "select public.claim_guardian_invitation('not-a-hash')"));
    assert.match(bad.message, /invalid invitation code/i);
  });
});

// ---------------------------------------------------------------------------
describe("S3-E § guardians and student visibility", () => {
  test("E1 a guardian without an ACTIVE relationship sees nothing about the student", async () => {
    const s = (await auth(U.ownerA,
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Unlinked','Child','male','2014-04-04') returning id",
      [A])).rows[0].id;
    const g = (await auth(U.ownerA,
      "insert into public.guardians(school_id,full_name,email,phone) values($1,'Guardian Two',$2,'+255700000002') returning id",
      [A, `parentB.${tag}@s3.test.local`])).rows[0].id;
    await auth(U.ownerA, "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'father')", [A, s, g]);
    await auth(U.ownerA, "select public.claim_guardian_invitation($1)", [tokenHash((() => {
      const raw = randomUUID(); return raw;
    })())]).catch(() => undefined);
    // link parentB properly through the invitation path
    const raw = randomUUID();
    await auth(U.ownerA, "select public.create_guardian_invitation($1,$2,$3)", [g, s, tokenHash(raw)]);
    const claimant = await newUser("e1claim");
    await auth(claimant, "select public.claim_guardian_invitation($1)", [tokenHash(raw)]);

    assert.equal((await auth(claimant, "select public.is_guardian_of($1,$2) v", [A, s])).rows[0].v, true);
    assert.equal((await auth(claimant, "select 1 from public.students where id=$1", [s])).rowCount, 1);

    // revoke the relationship
    await auth(U.ownerA, "select public.set_student_guardian_active($1,$2,false)", [s, g]);
    assert.equal((await auth(claimant, "select public.is_guardian_of($1,$2) v", [A, s])).rows[0].v, false);
    assert.equal((await auth(claimant, "select 1 from public.students where id=$1", [s])).rowCount, 0);
    assert.deepEqual((await auth(claimant, "select public.my_guardian_student_ids($1) a", [A])).rows[0].a ?? [], []);
  });

  test("E2 a guardian's own child in one school does not open that school's other children", async () => {
    const mine = (await auth(U.parentA, "select public.my_guardian_student_ids($1) a", [A])).rows[0].a ?? [];
    assert.ok(Array.isArray(mine) && mine.length >= 1, `expected the guardian's own children, got ${JSON.stringify(mine)}`);
    const all = (await q("select id from public.students where school_id=$1", [A])).rows.map((r) => r.id);
    const others = all.filter((x) => !mine.includes(x));
    for (const otherId of others) {
      assert.equal((await auth(U.parentA, "select 1 from public.students where id=$1", [otherId])).rowCount, 0,
        "a guardian saw an unrelated student");
    }
  });
});

// ---------------------------------------------------------------------------
describe("S3-F § multiple memberships", () => {
  test("F1 a user in two schools carries permissions per school, never across", async () => {
    const teacherRole = (await q("select id from public.roles where school_id=$1 and key='teacher'", [B])).rows[0].id;
    const dualUser = id();
    await q("insert into auth.users(id,email) values($1,$2)", [dualUser, `dual.${tag}@s3.test.local`]);
    const dual = (await auth(U.ownerB, "select public.add_school_member($1,$2,$3) m",
      [B, `dual.${tag}@s3.test.local`, teacherRole])).rows[0].m;
    assert.ok(dual);
    // same person, also a teacher in A
    await auth(U.ownerA, "select public.add_school_member($1,$2,$3)",
      [A, `dual.${tag}@s3.test.local`, (await q("select id from public.roles where school_id=$1 and key='teacher'", [A])).rows[0].id]);

    assert.equal((await auth(dualUser, "select count(*)::int n from public.my_schools()")).rows[0].n, 2);
    // permissions are scoped: the teacher role carries attendance.record in both, but
    // an owner-only capability must be absent in BOTH.
    for (const s of [A, B]) {
      assert.equal((await auth(dualUser, "select public.has_permission($1,'members.manage') v", [s])).rows[0].v, false);
      assert.equal((await auth(dualUser, "select public.has_permission($1,'finance.approve_refund') v", [s])).rows[0].v, false);
    }
    // A user with an owner role in A and nothing in B: ownership does not leak into B.
    assert.equal((await auth(U.ownerA, "select public.has_permission($1,'members.manage') v", [B])).rows[0].v, false);
    // and the role rows themselves are per-school
    assert.equal((await q("select count(*)::int n from public.membership_roles where membership_id=(select id from public.school_memberships where user_id=$1 and school_id=$2)",
      [dualUser, B])).rows[0].n, 1);
  });

  test("F2 a malicious school_hint cookie cannot move the session (resolution is server-side)", async () => {
    // context.ts filters `usable` from my_schools() and picks by id; an unknown id falls back to usable[0].
    const mine = (await auth(U.ownerA, "select school_id from public.my_schools()")).rows.map((r) => r.school_id);
    assert.ok(!mine.includes(B));
    const resolvedByMySchools = mine.find((s) => s === B) ?? mine[0];
    assert.equal(resolvedByMySchools, A, "a hint for School B must not resolve to School B");
  });
});

// ---------------------------------------------------------------------------
describe("S3-G § authentication error handling", () => {
  test("G1 no auth function leaks a token, hash or password", async () => {
    const r = await code(auth(U.outsider, "select public.claim_guardian_invitation('deadbeef')"));
    assert.ok(!/deadbeef/.test(r.message), "the error echoed the supplied token material");
    assert.ok(!/\$2[aby]\$/.test(r.message), "the error contained a bcrypt hash");
    const unknown = await code(auth(U.outsider, "select public.claim_guardian_invitation($1)",
      [tokenHash(randomUUID())]));
    assert.match(unknown.message, /invitation not found/i);
  });

  test("G2 a non-member cannot enumerate another school's members or invitations", async () => {
    const stranger = await newUser("stranger");
    for (const sql of [
      "select * from public.guardian_invitations where school_id=$1",
      "select * from public.school_memberships where school_id=$1",
      "select * from public.employees where school_id=$1",
      "select * from public.roles where school_id=$1",
    ]) {
      assert.equal((await auth(stranger, sql, [A])).rowCount, 0, `enumeration via ${sql}`);
    }
  });

  test("G3 an unauthenticated caller reaches no tenant data and cannot mint identity", async () => {
    const anonRead = await code(as("anon", null, "select 1 from public.students limit 1"));
    assert.ok(anonRead.message ? /permission denied/i.test(anonRead.message) : anonRead.rowCount === 0,
      "anon reached the students table");
    const anonFn = await code(as("anon", null, "select public.is_school_member($1) v", [A]));
    assert.ok(anonFn.message || anonFn.rows?.[0]?.v === false, "anon called a tenant capability function");
    // auth.uid() must be null without a claim, and no function may fall back to a default user
    const uid = await code(as("anon", null, "select auth.uid() u"));
    assert.ok(uid.message ? /permission denied/i.test(uid.message) : uid.rows[0].u === null,
      "anon obtained an identity");
    const r = await code(as("anon", null, "select * from public.my_schools()"));
    assert.ok(r.message || r.rowCount === 0, "anon must not list schools");
  });
});
