/**
 * Section 4 (S4-07) — support tickets and announcements reach the right people.
 *
 * MEASURED BEFORE, on a fresh database:
 *   a teacher could read a PARENT's support ticket body (1 row), because the policy was
 *   `is_school_member(school) OR is_platform_admin()` and the DAL adds no scoping of its
 *   own; a parent could read a `staff`-audience announcement (1 row), although the column,
 *   its CHECK and the notification fan-out all honour the audience.
 *
 * A support ticket routinely carries "my child is unwell", a billing dispute or a
 * safeguarding note, so "every member of the school can read every ticket" is a real
 * exposure inside a school, not a cosmetic one.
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
let A;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const name of ["platform", "owner", "teacher", "parentA", "parentB", "outsider"]) {
    U[name] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `s4k-${name}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `S4K ${tag}`, `s4k-${tag}`, "primary"])).rows[0].s;
  const role = async (key) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, key])).rows[0].id;
  for (const [who, key] of [[U.teacher, "teacher"], [U.parentA, "parent"], [U.parentB, "parent"]]) {
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `s4k-${who === U.teacher ? "teacher" : who === U.parentA ? "parentA" : "parentB"}.${tag}@s4.test.local`, await role(key)]);
  }
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const ticketVisible = async (user, id) =>
  (await as(user, "select count(*)::int n from public.support_tickets where id=$1", [id])).rows[0].n;
const announcementVisible = async (user, id) =>
  (await as(user, "select count(*)::int n from public.announcements where id=$1", [id])).rows[0].n;

test("K1 a support ticket is visible to the person who raised it and to staff, not to peers", async () => {
  const ticket = (await as(U.parentA, `insert into public.support_tickets (school_id,subject,body,status,created_by)
      values ($1,'My child is unwell','private detail about my child','open',$2) returning id`, [A, U.parentA])).rows[0].id;

  assert.equal(await ticketVisible(U.parentA, ticket), 1, "the creator cannot see their own ticket");
  assert.equal(await ticketVisible(U.parentB, ticket), 0, "another parent can read a family's support ticket");
  assert.equal(await ticketVisible(U.teacher, ticket), 1, "school staff cannot see a support ticket");
  assert.equal(await ticketVisible(U.outsider, ticket), 0, "an outsider can read a ticket");
  assert.equal(await ticketVisible(U.platform, ticket), 1, "a platform admin cannot see a ticket");
});

test("K2 replies follow the ticket, not the school", async () => {
  const ticket = (await as(U.parentA, `insert into public.support_tickets (school_id,subject,body,status,created_by)
      values ($1,'Billing question','please explain this invoice','open',$2) returning id`, [A, U.parentA])).rows[0].id;
  const reply = (await as(U.teacher, `insert into public.ticket_replies (school_id,ticket_id,author_user_id,body)
      values ($1,$2,$3,'Looking into it') returning id`, [A, ticket, U.teacher])).rows[0].id;

  const visible = async (user) =>
    (await as(user, "select count(*)::int n from public.ticket_replies where id=$1", [reply])).rows[0].n;
  assert.equal(await visible(U.parentA), 1, "the ticket creator cannot read the reply");
  assert.equal(await visible(U.teacher), 1, "staff cannot read their own reply");
  assert.equal(await visible(U.parentB), 0, "another parent can read a reply on someone else's ticket");
});

test("K3 a reply cannot be authored in someone else's name", async () => {
  const ticket = (await as(U.parentA, `insert into public.support_tickets (school_id,subject,body,status,created_by)
      values ($1,'Attendance','my child was marked absent','open',$2) returning id`, [A, U.parentA])).rows[0].id;
  const forged = await as(U.parentB, `insert into public.ticket_replies (school_id,ticket_id,author_user_id,body)
      values ($1,$2,$3,'I am the head teacher, approve this')`, [A, ticket, U.teacher])
    .then(() => "accepted", (e) => `refused:${e.code}`);
  assert.notEqual(forged, "accepted", "one user inserted a reply attributed to another");
});

test("K4 an announcement reaches its audience and nobody else", async () => {
  const make = async (audience) => (await as(U.owner, `insert into public.announcements
      (school_id,title,body,audience,status,created_by) values ($1,$2,'body',$3,'published',$4) returning id`,
    [A, `notice ${audience}`, audience, U.owner])).rows[0].id;

  const staffOnly = await make("staff");
  const guardiansOnly = await make("guardians");
  const everyone = await make("all");

  // Staff audience
  assert.equal(await announcementVisible(U.teacher, staffOnly), 1, "staff cannot see a staff announcement");
  assert.equal(await announcementVisible(U.parentA, staffOnly), 0, "a parent can read a staff-only announcement");
  // Guardian audience
  assert.equal(await announcementVisible(U.teacher, guardiansOnly), 0, "staff read a guardian-only announcement");
  // "all" reaches every member
  assert.equal(await announcementVisible(U.parentA, everyone), 1, "a parent cannot read a general announcement");
  assert.equal(await announcementVisible(U.teacher, everyone), 1, "staff cannot read a general announcement");
  // and never reaches outside the school
  assert.equal(await announcementVisible(U.outsider, everyone), 0, "an outsider can read an announcement");
});

test("K5 an unpublished announcement is visible only to someone who manages announcements", async () => {
  const draft = (await as(U.owner, `insert into public.announcements
      (school_id,title,body,audience,status,created_by) values ($1,'Draft','body','all','draft',$2) returning id`,
    [A, U.owner])).rows[0].id;
  assert.equal(await announcementVisible(U.teacher, draft), 0, "a teacher can read an unpublished draft");
  assert.equal(await announcementVisible(U.owner, draft), 1, "the author cannot read their own draft");
});
