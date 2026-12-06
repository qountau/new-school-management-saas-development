// Section 3 — the STAFF-INVITE journey.
//
// A shared school code lets a person ASK to join; an existing administrator must
// approve. Everything below is measured as the real `authenticated` role, one
// commit per call, so each step is a separate request like production.
//
// The three properties the brief names:
//   1. an invite cannot be REUSED (one code, one membership; one request, one review)
//   2. a requester cannot SELF-APPROVE
//   3. a requester cannot obtain an UNAUTHORISED ROLE
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { randomUUID } from "node:crypto";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);

const root = new pg.Client({ connectionString: DB });
let tenant;

const id = () => randomUUID();
const q = (sql, params) => root.query(sql, params);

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
const err = (p) => p.then((r) => ({ ok: true, rows: r.rows }), (e) => ({ ok: false, message: String(e.message) }));

/** A fresh account with no membership anywhere. */
async function person(label) {
  const u = id();
  const email = `${label}.${u.slice(0, 8)}.${tag}@s3.test.local`;
  await q("insert into auth.users(id,email) values($1,$2)", [u, email]);
  return { id: u, email };
}

const U = {};
let A, code, ownerRole, teacherRole;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  U.platform = (await person("platform")).id;
  U.owner = (await person("owner")).id;
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,'primary') s",
    [U.owner, `S3 Staff ${tag}`, `s3-staff-${tag}`])).rows[0].s;
  code = (await q("select code from public.school_staff_invite_codes where school_id=$1", [A])).rows[0].code;
  ownerRole = (await q("select id from public.roles where school_id=$1 and key='school_owner'", [A])).rows[0].id;
  teacherRole = (await q("select id from public.roles where school_id=$1 and key='teacher'", [A])).rows[0].id;
});

after(async () => {
  await Promise.all([root.end(), tenant.end()]);
});

describe("S3-H § staff invite: requesting access", () => {
  test("H1 a valid code lets a person REQUEST, but grants nothing until an administrator approves", async () => {
    const applicant = await person("applicant");
    const request = (await auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4) r",
      [code, "Applicant One", "+255700000010", "teacher"])).rows[0].r;
    assert.ok(request);

    // The request alone is inert: no membership, no role, no permissions, no data.
    assert.equal((await q("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2", [A, applicant.id])).rows[0].n, 0);
    assert.equal((await auth(applicant.id, "select public.is_school_member($1) v", [A])).rows[0].v, false);
    assert.deepEqual((await auth(applicant.id, "select public.my_role_keys($1) k", [A])).rows[0].k, []);
    assert.equal((await auth(applicant.id, "select 1 from public.students where school_id=$1", [A])).rowCount, 0);
    assert.equal((await q("select status from public.staff_registration_requests where id=$1", [request])).rows[0].status, "pending");

    // An administrator approves; only now does membership appear.
    await auth(U.owner, "select public.review_staff_registration($1,true)", [request]);
    assert.equal((await auth(applicant.id, "select public.is_school_member($1) v", [A])).rows[0].v, true);
    assert.deepEqual((await auth(applicant.id, "select public.my_role_keys($1) k", [A])).rows[0].k, ["teacher"]);
    assert.equal((await q("select status from public.staff_registration_requests where id=$1", [request])).rows[0].status, "approved");
  });

  test("H2 the requester cannot approve their own request", async () => {
    const applicant = await person("selfapprove");
    const request = (await auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4) r",
      [code, "Self Approver", null, "teacher"])).rows[0].r;

    const attempt = await err(auth(applicant.id, "select public.review_staff_registration($1,true)", [request]));
    assert.equal(attempt.ok, false, "a requester approved their own join request");
    assert.match(attempt.message, /permission denied/i);
    assert.equal((await q("select status from public.staff_registration_requests where id=$1", [request])).rows[0].status, "pending");
    assert.equal((await q("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2", [A, applicant.id])).rows[0].n, 0);

    // Nor can a peer who is only a teacher approve it.
    const peer = await person("peer");
    await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, peer.email, teacherRole]);
    const peerAttempt = await err(auth(peer.id, "select public.review_staff_registration($1,true)", [request]));
    assert.equal(peerAttempt.ok, false, "a teacher approved someone else's join request");
    assert.match(peerAttempt.message, /permission denied/i);
  });

  test("H3 an administrative role cannot be requested at all", async () => {
    for (const role of ["headmaster", "school_admin", "school_owner", "parent"]) {
      const applicant = await person(`role-${role}`);
      const attempt = await err(auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4)",
        [code, `Wants ${role}`, null, role]));
      assert.equal(attempt.ok, false, `requesting '${role}' was accepted`);
      if (role === "school_owner" || role === "parent") assert.match(attempt.message, /invalid staff role/i);
      else assert.match(attempt.message, /must be granted by an existing administrator/i);
    }
    // and the pending requests table never held one
    assert.equal((await q("select count(*)::int n from public.staff_registration_requests where school_id=$1 and requested_role in ('headmaster','school_admin','school_owner')", [A])).rows[0].n, 0);
  });

  test("H4 a request cannot be re-submitted while one is pending, and an existing member cannot request", async () => {
    const applicant = await person("dupe");
    await auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4)", [code, "Dupe", null, "teacher"]);
    const again = await err(auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4)", [code, "Dupe", null, "teacher"]));
    assert.equal(again.ok, false, "a second concurrent request was accepted");
    assert.match(again.message, /already pending/i);

    const member = await person("member");
    await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, member.email, teacherRole]);
    const asMember = await err(auth(member.id, "select public.request_staff_registration($1,$2,$3,$4)", [code, "Member", null, "accountant"]));
    assert.equal(asMember.ok, false, "an existing member requested a second membership via the code");
    assert.match(asMember.message, /already a member/i);
  });

  test("H5 an unknown or inactive-school code grants nothing", async () => {
    const applicant = await person("badcode");
    const bad = await err(auth(applicant.id, "select public.request_staff_registration('NOTACODE',$1,$2,'teacher')", ["Nope", null]));
    assert.equal(bad.ok, false);
    assert.match(bad.message, /invalid school code/i);
    assert.equal((await q("select count(*)::int n from public.staff_registration_requests where user_id=$1", [applicant.id])).rows[0].n, 0);

    // a suspended school's code stops working
    await q("update public.schools set status='suspended' where id=$1", [A]);
    const suspendedCode = await err(auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4)", [code, "Suspended", null, "teacher"]));
    await q("update public.schools set status='active' where id=$1", [A]);
    assert.equal(suspendedCode.ok, false, "a suspended school still accepted join requests");
    assert.match(suspendedCode.message, /invalid school code/i);
  });

  test("H6 approval grants exactly the requested role — never a different, higher one", async () => {
    // Two approver levels exist: the owner (can assign anything it holds) and a
    // school_admin. Whatever the approver, the membership must carry the requested
    // role and nothing more, and a role the approver could not assign must be refused.
    const admin = await person("admin");
    const adminRole = (await q("select id from public.roles where school_id=$1 and key='school_admin'", [A])).rows[0].id;
    await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, admin.email, adminRole]);

    const accountant = await person("accountant");
    const made = await err(auth(accountant.id, "select public.request_staff_registration($1,$2,$3,$4) r",
      [code, "Wants Finance", null, "accountant"]));
    assert.ok(made.rows?.[0]?.r, `the request was not created: ${made.message ?? JSON.stringify(made.rows)}`);
    const request = made.rows[0].r;
    assert.equal((await q("select requested_role from public.staff_registration_requests where id=$1", [request])).rows[0].requested_role, "accountant");

    await auth(U.owner, "select public.review_staff_registration($1,true)", [request]);
    const granted = (await q(`select r.key from public.membership_roles mr join public.roles r on r.id=mr.role_id
      join public.school_memberships m on m.id=mr.membership_id
      where m.school_id=$1 and m.user_id=$2`, [A, accountant.id])).rows.map((x) => x.key);
    assert.deepEqual(granted, ["accountant"], `approval granted ${granted.join(",")}`);

    // The approver cannot silently upgrade a request: the RPC takes no role argument,
    // so the only role available to it is the one stored on the request row.
    const roleArgs = (await q(`select pg_get_function_identity_arguments(p.oid) a from pg_proc p
      where p.pronamespace='public'::regnamespace and p.proname='review_staff_registration'`)).rows[0].a;
    assert.ok(!/role/i.test(roleArgs), `review_staff_registration exposes a role argument: ${roleArgs}`);

    // And a role the approver may not hand out is refused, even at approval time:
    // make a second admin whose own permissions are stripped of accountant's rights
    // by asking them to approve into a role they cannot assign is not reachable via
    // this RPC (role comes from the request), so assert the guard directly.
    const canAssign = (await auth(admin.id, "select public.can_assign_role($1,$2) c", [A, ownerRole])).rows[0].c;
    assert.equal(canAssign, false, "a school_admin could assign school_owner");
    const escalate = await err(auth(admin.id, "select public.change_member_role($1,$2)",
      [(await q("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, admin.id])).rows[0].id, ownerRole]));
    assert.equal(escalate.ok, false, "a school_admin promoted themselves to owner");
  });

});
describe("S3-H § staff invite: review and reuse", () => {
  test("H7 an approval cannot be replayed and a request cannot be approved twice", async () => {
    const applicant = await person("twice");
    const request = (await auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4) r", [code, "Twice", null, "teacher"])).rows[0].r;
    await auth(U.owner, "select public.review_staff_registration($1,true)", [request]);
    const replay = await err(auth(U.owner, "select public.review_staff_registration($1,true)", [request]));
    assert.equal(replay.ok, false, "an already-reviewed request was approved again");
    assert.match(replay.message, /already reviewed/i);
    // still exactly one membership and one role row
    assert.equal((await q("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2", [A, applicant.id])).rows[0].n, 1);
    assert.equal((await q(`select count(*)::int n from public.membership_roles mr join public.school_memberships m on m.id=mr.membership_id where m.user_id=$1 and m.school_id=$2`, [applicant.id, A])).rows[0].n, 1);
  });

  test("H8 an approved person cannot reuse the code to gain a second, different role", async () => {
    const applicant = await person("escalate");
    const first = (await auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4) r", [code, "Escalate", null, "teacher"])).rows[0].r;
    await auth(U.owner, "select public.review_staff_registration($1,true)", [first]);

    const second = await err(auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4)", [code, "Escalate", null, "accountant"]));
    assert.equal(second.ok, false, "an existing member reused the invite code");
    assert.match(second.message, /already a member/i);

    // a rejected request does not let them back in either
    const third = await person("rejected");
    const req = (await auth(third.id, "select public.request_staff_registration($1,$2,$3,$4) r", [code, "Rejected", null, "teacher"])).rows[0].r;
    const badReview = await err(auth(U.owner, "select public.review_staff_registration($1,false)", [req]));
    assert.equal(badReview.ok, false, "a rejection without a reason was accepted");
    await auth(U.owner, "select public.review_staff_registration($1,false,'Not a fit for this role')", [req]);
    assert.equal((await q("select status from public.staff_registration_requests where id=$1", [req])).rows[0].status, "rejected");
    assert.equal((await q("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2", [A, third.id])).rows[0].n, 0);
    const reReview = await err(auth(U.owner, "select public.review_staff_registration($1,true)", [req]));
    assert.equal(reReview.ok, false, "a rejected request was later approved");
  });

  test("H9 the code itself is a capability: only settings.manage may read or rotate it", async () => {
    const teacher = await person("codepeer");
    await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, teacher.email, teacherRole]);
    assert.equal((await err(auth(teacher.id, "select public.my_school_invite_code($1)", [A]))).ok, false);
    assert.equal((await err(auth(teacher.id, "select public.rotate_school_invite_code($1)", [A]))).ok, false);
    // an outsider cannot read it either
    const outsider = await person("codeoutsider");
    assert.equal((await err(auth(outsider.id, "select public.my_school_invite_code($1)", [A]))).ok, false);
    // and the raw table has no authenticated grant at all
    assert.equal((await err(auth(outsider.id, "select code from public.school_staff_invite_codes where school_id=$1", [A]))).ok, false);

    // rotating invalidates the old code for NEW requests (existing pending ones are
    // already reviewed by an administrator, so they are not the risk)
    const stale = code;
    const fresh = (await auth(U.owner, "select public.rotate_school_invite_code($1) c", [A])).rows[0].c;
    assert.ok(fresh && fresh !== stale);
    const applicant = await person("afterrotate");
    const old = await err(auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4)", [stale, "Old Code", null, "teacher"]));
    assert.equal(old.ok, false, "the rotated-out code still granted a join request");
    code = fresh;
  });
});

describe("S3-H § staff invite: concurrency", () => {
  test("H10 two simultaneous approvals of one request produce one membership", async () => {
    const applicant = await person("raceapprove");
    const request = (await auth(applicant.id, "select public.request_staff_registration($1,$2,$3,$4) r", [code, "Race", null, "teacher"])).rows[0].r;
    const review = () => {
      const c = new pg.Client({ connectionString: DB });
      return c.connect().then(async () => {
        try {
          await c.query("begin");
          await c.query("set local role authenticated");
          await c.query("select set_config('request.jwt.claim.sub',$1,true)", [U.owner]);
          await c.query("select public.review_staff_registration($1,true)", [request]);
          await c.query("commit");
          return true;
        } catch {
          await c.query("rollback").catch(() => undefined);
          return false;
        } finally {
          await c.end().catch(() => undefined);
        }
      });
    };
    const results = await Promise.all([review(), review()]);
    assert.equal(results.filter(Boolean).length, 1, `both simultaneous approvals succeeded: ${results}`);
    assert.equal((await q("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2", [A, applicant.id])).rows[0].n, 1);
    assert.equal((await q(`select count(*)::int n from public.membership_roles mr join public.school_memberships m on m.id=mr.membership_id where m.user_id=$1 and m.school_id=$2`, [applicant.id, A])).rows[0].n, 1);
  });

  test("H11 two simultaneous requests from one person produce one request", async () => {
    const applicant = await person("racerequest");
    const send = () => {
      const c = new pg.Client({ connectionString: DB });
      return c.connect().then(async () => {
        try {
          await c.query("begin");
          await c.query("set local role authenticated");
          await c.query("select set_config('request.jwt.claim.sub',$1,true)", [applicant.id]);
          await c.query("select public.request_staff_registration($1,$2,$3,$4)", [code, "Race Req", null, "teacher"]);
          await c.query("commit");
          return true;
        } catch {
          await c.query("rollback").catch(() => undefined);
          return false;
        } finally {
          await c.end().catch(() => undefined);
        }
      });
    };
    const results = await Promise.all([send(), send()]);
    assert.equal(results.filter(Boolean).length, 1, `two identical join requests were both accepted: ${results}`);
    assert.equal((await q("select count(*)::int n from public.staff_registration_requests where school_id=$1 and user_id=$2", [A, applicant.id])).rows[0].n, 1);
  });
});
