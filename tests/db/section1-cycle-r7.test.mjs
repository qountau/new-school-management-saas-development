// Cycle R7 adversarial regressions — recipient authorisation on outbound fan-out,
// plus a cross-tenant existence oracle.
//
// Pre-fix behaviour is quoted above each test; both defects were reproduced in
// rolled-back transactions against the schema at migration 041.
//
// Root cause (S1-021): `notify_announcement()` and `resend_reminder()` build
// their recipient list straight from `student_guardians` without looking at
// `student_guardians.active`, so a guardian link revoked through
// `set_student_guardian_active(p_student,p_guardian,false)` — which exists,
// audits `guardian_link.revoked` and is covered by R5 tests — keeps receiving
// every announcement and reminder for the child. `send_message()` is the only
// one of the three fan-outs that filters `sg.active`. `notify_announcement()`
// is also not idempotent, so each call duplicates the whole fan-out.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = {platform: uid(), owner: uid(), desk: uid(), live: uid(), revoked: uid(), other: uid(), outsider: uid()};
let A, B, student, year, liveGuardian, revokedGuardian, announcement;

async function as(role, user, sql, params = []) {
  await c.query("savepoint cycle_r7");
  try {
    await c.query(`set local role ${role}`);
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint cycle_r7");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint cycle_r7");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const root = (sql, params) => c.query(sql, params);
const notifCount = async (school, user) =>
  (await root("select count(*)::int n from public.notifications where school_id=$1 and user_id=$2", [school, user])).rows[0].n;
const outboxTo = async (school, guardianId) =>
  (await root("select count(*)::int n from public.message_outbox where school_id=$1 and guardian_id=$2", [school, guardianId])).rows[0].n;

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(U)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@r7.test`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.owner, `Cycle R7 ${tag}`, `r7-${tag}`, "primary"])).rows[0].id;
  B = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.other, `Cycle R7 B ${tag}`, `r7b-${tag}`, "primary"])).rows[0].id;

  const roles = Object.fromEntries((await root("select key,id from public.roles where school_id=$1", [A])).rows.map((r) => [r.key, r.id]));
  const parentRole = roles.parent;
  // Front desk: may manage guardians, send messages and re-send fee reminders.
  const desk = (await auth(U.owner,
    "insert into public.roles(school_id,key,name,is_system) values($1,'reception','Reception',false) returning id", [A])).rows[0].id;
  await auth(U.owner,
    `insert into public.role_permissions(school_id,role_id,permission_id)
     select $1,$2,id from public.permissions
      where key in ('guardians.manage','messages.send','finance.record_payment','finance.view','students.view')`, [A, desk]);

  for (const [user, key] of [[U.live, parentRole], [U.revoked, parentRole], [U.desk, desk]]) {
    await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `${Object.keys(U).find((k) => U[k] === user)}.${tag}@r7.test`, key]);
  }

  year = (await auth(U.owner,
    "insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'Year 2026','2026-01-01','2026-12-31',true) returning id", [A])).rows[0].id;
  student = (await auth(U.owner,
    `insert into public.students(school_id,admission_number,first_name,last_name,gender,date_of_birth)
     values($1,$2,'R7','Child','male','2013-06-06') returning id`, [A, `r7-${tag}`])).rows[0].id;

  liveGuardian = (await auth(U.owner,
    "insert into public.guardians(school_id,full_name,phone,email,user_id) values($1,'R7 Live','+255700000071',$2,$3) returning id",
    [A, `live.${tag}@r7.test`, U.live])).rows[0].id;
  revokedGuardian = (await auth(U.owner,
    "insert into public.guardians(school_id,full_name,phone,email,user_id) values($1,'R7 Revoked','+255700000072',$2,$3) returning id",
    [A, `revoked.${tag}@r7.test`, U.revoked])).rows[0].id;

  for (const g of [liveGuardian, revokedGuardian]) {
    await auth(U.owner,
      "insert into public.student_guardians(school_id,student_id,guardian_id,relationship,active) values($1,$2,$3,'mother',true)",
      [A, student, g]);
  }
  announcement = (await auth(U.owner,
    "insert into public.announcements(school_id,title,body,audience,status) values($1,'R7 notice','Body for R7','all','published') returning id",
    [A])).rows[0].id;
});
after(async () => { await c.query("rollback"); await c.end(); });

// A guardian is an ordinary member of the school (their account is linked to a
// `parent` membership), so "did they get a notification?" is only meaningful for
// an announcement whose audience is exactly `guardians`: a `staff` or `all`
// announcement legitimately reaches a parent account through the staff branch.
// R7-05 covers that direction separately.
const guardianAnnouncement = async () =>
  (await auth(U.owner,
    `insert into public.announcements(school_id,title,body,audience,status)
     values($1,'R7 guardians notice','Body for R7 guardians','guardians','published') returning id`, [A])).rows[0].id;

const announcementNotifs = async (announcement) =>
  (await root("select user_id, count(*)::int n from public.notifications where school_id=$1 and announcement_id=$2 group by 1",
    [A, announcement])).rows;

describe("R7-01 a revoked guardian receives no new announcement", () => {
  // PRE-FIX: after set_student_guardian_active(...,false) the link's `active`
  // was false and the revocation was audited, yet notify_announcement() created
  // a fresh notification for the revoked guardian on every call — the guardian
  // branch selected every account-holding guardian and never checked `active`.
  test("revocation is honoured by notify_announcement", async () => {
    await auth(U.desk, "select public.set_student_guardian_active($1,$2,false)", [student, revokedGuardian]);
    assert.equal((await root("select active from public.student_guardians where student_id=$1 and guardian_id=$2",
      [student, revokedGuardian])).rows[0].active, false, "the link really is revoked");

    const announcement = await guardianAnnouncement();
    await auth(U.owner, "select public.notify_announcement($1,$2)", [A, announcement]);
    const rows = (await announcementNotifs(announcement)).filter((r) => r.user_id !== U.owner);
    assert.deepEqual(rows.map((r) => r.user_id), [U.live], "only the still-active guardian is addressed");
    assert.equal(rows[0].n, 1);
  });

  test("re-activating the link lets the guardian receive announcements again", async () => {
    await auth(U.desk, "select public.set_student_guardian_active($1,$2,true)", [student, revokedGuardian]);
    try {
      const announcement = await guardianAnnouncement();
      await auth(U.owner, "select public.notify_announcement($1,$2)", [A, announcement]);
      const recipients = (await announcementNotifs(announcement)).map((r) => r.user_id).sort();
      assert.deepEqual(recipients, [U.live, U.revoked].sort());
    } finally {
      // Restore the fixture even when the assertion above fails, so a failure in
      // this test cannot masquerade as a failure in the next one.
      await auth(U.desk, "select public.set_student_guardian_active($1,$2,false)", [student, revokedGuardian]);
    }
  });
});

describe("R7-02 a revoked guardian receives no new child-specific message", () => {
  // PRE-FIX: resend_reminder() selected `sg.guardian_id` with no `sg.active`
  // predicate, so it queued a fresh SMS row for the revoked guardian.
  test("revocation is honoured by resend_reminder", async () => {
    const stage = (await auth(U.owner,
      "insert into public.reminder_stages(school_id,name,offset_days) values($1,'R7 stage',0) returning id", [A])).rows[0].id;
    // Fixture data, not the behaviour under test: invoices are written by the
    // fee engine, so build this one as the owner connection.
    const invoice = (await root(
      `insert into public.invoices(school_id,invoice_number,student_id,academic_year_id,currency,total_amount,status,due_on)
       values($1,$2,$3,$4,'TZS',100000,'issued',current_date) returning id`,
      [A, `R7-${tag}`, student, year])).rows[0].id;

    const beforeRevoked = await outboxTo(A, revokedGuardian);
    const result = (await auth(U.desk, "select public.resend_reminder($1,$2,$3) r", [A, invoice, stage])).rows[0].r;
    assert.equal(await outboxTo(A, revokedGuardian), beforeRevoked,
      "a revoked guardian must not get a new child-specific message");
    assert.equal(await outboxTo(A, liveGuardian), 1, "the active guardian is still messaged");
    assert.equal(result.queued, 1, "the RPC reports only the recipients it actually queued");
  });

  test("the send_message path still filters revocation and still works", async () => {
    const sent = (await auth(U.desk, "select public.send_message($1,$2,'R7 subject','R7 body','sms') n", [A, student])).rows[0].n;
    assert.equal(sent, 1, "only the active guardian is addressed");
    assert.equal(await outboxTo(A, liveGuardian), 2);
  });
});

describe("R7-03 announcement fan-out is idempotent per announcement", () => {
  // PRE-FIX: calling notify_announcement() twice for one published announcement
  // created 12 notification rows for 3 recipients (6 per call) — once per call,
  // and the `all` audience reached a guardian who is also a staff member twice
  // inside a single call.
  test("a second call does not duplicate notifications", async () => {
    const announcement = (await auth(U.owner,
      `insert into public.announcements(school_id,title,body,audience,status)
       values($1,'R7 idempotent notice','Body for R7 idempotency','all','published') returning id`, [A])).rows[0].id;

    const first = (await auth(U.owner, "select public.notify_announcement($1,$2) n", [A, announcement])).rows[0].n;
    const second = (await auth(U.owner, "select public.notify_announcement($1,$2) n", [A, announcement])).rows[0].n;
    const rows = await announcementNotifs(announcement);

    assert.equal(second, 0, "re-fanning the same announcement must create nothing");
    assert.equal((await root("select count(*)::int n from public.notifications where school_id=$1 and announcement_id=$2",
      [A, announcement])).rows[0].n, first, "no duplicates were produced by the second call");
    assert.equal(new Set(rows.map((r) => r.user_id)).size, rows.length, "one row per recipient");
    assert.ok(rows.every((r) => r.n === 1), "a recipient addressed by both branches still gets one notification");
  });
});

describe("R7-05 a staff-only announcement does not reach guardians", () => {
  // PRE-FIX: the staff branch of notify_announcement selected every active
  // membership. A guardian account holds a `parent` membership, so
  // audience='staff' produced a notification for that parent (observed YES),
  // leaking staff-directed content to guardians.
  test("audience=staff addresses staff roles only", async () => {
    const announcement = (await auth(U.owner,
      `insert into public.announcements(school_id,title,body,audience,status)
       values($1,'R7 staff only','Body for staff only','staff','published') returning id`, [A])).rows[0].id;
    await auth(U.owner, "select public.notify_announcement($1,$2)", [A, announcement]);
    const recipients = (await announcementNotifs(announcement)).map((r) => r.user_id);
    assert.ok(recipients.includes(U.owner), "the owner holds a staff role and is addressed");
    assert.ok(!recipients.includes(U.live), "a guardian must not receive a staff-only announcement");
    assert.ok(!recipients.includes(U.revoked));
  });

  test("audience=guardians does not address staff", async () => {
    const announcement = await guardianAnnouncement();
    await auth(U.owner, "select public.notify_announcement($1,$2)", [A, announcement]);
    const recipients = (await announcementNotifs(announcement)).map((r) => r.user_id);
    assert.ok(!recipients.includes(U.owner), "staff are not guardians of this child");
    assert.ok(recipients.includes(U.live));
  });
});

describe("R7-04 would_remove_last_owner is not a cross-tenant oracle", () => {
  // PRE-FIX: any authenticated user could learn membership facts about another
  // tenant — true meant "this membership is (one of) that school's owners",
  // false meant "it is somebody else".
  test("a foreign tenant's membership cannot be interrogated", async () => {
    const ownerMembershipB = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [B, U.other])).rows[0].id;
    await assert.rejects(
      auth(U.owner, "select public.would_remove_last_owner($1,$2)", [B, ownerMembershipB]),
      /permission denied/i,
    );
    await assert.rejects(
      auth(U.outsider, "select public.would_remove_last_owner($1,$2)", [B, ownerMembershipB]),
      /permission denied/i,
    );
    // Positive control: the last-owner rule must still be enforced inside the
    // school that actually owns the membership.
    const ownMembership = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.owner])).rows[0].id;
    assert.equal((await auth(U.owner, "select public.would_remove_last_owner($1,$2) r", [A, ownMembership])).rows[0].r, true);
    await assert.rejects(
      auth(U.owner, "select public.set_membership_status($1,'suspended')", [ownMembership]),
      /last owner|cannot change your own membership|permission denied/i,
      "the last active owner still cannot be suspended",
    );
  });
});
