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
  for (const name of ["platform", "owner", "teacher", "parentA", "parentB", "outsider", "bursar", "admin", "academic"]) {
    U[name] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `s4k-${name}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `S4K ${tag}`, `s4k-${tag}`, "primary"])).rows[0].s;
  const role = async (key) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, key])).rows[0].id;
  const nameOf = new Map([[U.teacher, "teacher"], [U.parentA, "parentA"], [U.parentB, "parentB"], [U.bursar, "bursar"], [U.admin, "admin"], [U.academic, "academic"]]);
  for (const [who, key] of [[U.teacher, "teacher"], [U.parentA, "parent"], [U.parentB, "parent"], [U.bursar, "accountant"], [U.admin, "school_admin"], [U.academic, "academic_officer"]]) {
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `s4k-${nameOf.get(who)}.${tag}@s4.test.local`, await role(key)]);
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
  // Owner decision (strict routing): a teacher is no longer staff-who-sees-every-ticket. The
  // headmaster and school admin answer for the queue; the category role answers its own.
  assert.equal(await ticketVisible(U.teacher, ticket), 0, "a teacher can read a family's support ticket");
  assert.equal(await ticketVisible(U.owner, ticket), 1, "the headmaster cannot see a support ticket");
  assert.equal(await ticketVisible(U.outsider, ticket), 0, "an outsider can read a ticket");
  assert.equal(await ticketVisible(U.platform, ticket), 1, "a platform admin cannot see a ticket");
});

test("K2 replies follow the ticket, not the school", async () => {
  const ticket = (await as(U.parentA, `insert into public.support_tickets (school_id,subject,body,category,status,created_by)
      values ($1,'Billing question','please explain this invoice','billing','open',$2) returning id`, [A, U.parentA])).rows[0].id;
  const reply = (await as(U.bursar, `insert into public.ticket_replies (school_id,ticket_id,author_user_id,body)
      values ($1,$2,$3,'Looking into it') returning id`, [A, ticket, U.bursar])).rows[0].id;

  const visible = async (user) =>
    (await as(user, "select count(*)::int n from public.ticket_replies where id=$1", [reply])).rows[0].n;
  assert.equal(await visible(U.parentA), 1, "the ticket creator cannot read the reply");
  assert.equal(await visible(U.bursar), 1, "the bursar cannot read their own reply");
  assert.equal(await visible(U.teacher), 0, "a teacher can read a reply on a billing ticket");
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

// ---------------------------------------------------------------------------
// Owner decision on S4-07: strict category routing.
//   billing -> accountant (bursar) · technical/data -> school_admin
//   training -> academic_officer  · other -> headmaster
// A headmaster and a school admin see every ticket; nobody else sees a ticket they
// did not write.
// ---------------------------------------------------------------------------

const ticketIn = async (author, category) => (await as(author,
  `insert into public.support_tickets (school_id,subject,body,category,status,created_by)
   values ($1,'Category check','a body long enough to pass the check','${category}','open',$2) returning id`,
  [A, author])).rows[0].id;

test("K6 a billing ticket reaches the bursar and not a teacher", async () => {
  const t = await ticketIn(U.parentA, "billing");
  assert.equal(await ticketVisible(U.bursar, t), 1, "the bursar cannot see a billing ticket");
  assert.equal(await ticketVisible(U.teacher, t), 0, "a teacher can read a family's billing dispute");
  assert.equal(await ticketVisible(U.parentB, t), 0, "another parent can read a billing dispute");
  assert.equal(await ticketVisible(U.academic, t), 0, "the academic officer can read a billing ticket");
  assert.equal(await ticketVisible(U.owner, t), 1, "the headmaster cannot see a billing ticket");
  assert.equal(await ticketVisible(U.admin, t), 1, "the school admin cannot see a billing ticket");
});

test("K7 a training ticket reaches the academic officer, not the bursar", async () => {
  const t = await ticketIn(U.parentA, "training");
  assert.equal(await ticketVisible(U.academic, t), 1, "the academic officer cannot see a training ticket");
  assert.equal(await ticketVisible(U.bursar, t), 0, "the bursar can read a training ticket");
  assert.equal(await ticketVisible(U.teacher, t), 0, "a teacher can read a training ticket");
});

test("K8 technical and data tickets reach the school admin", async () => {
  for (const category of ["technical", "data"]) {
    const t = await ticketIn(U.parentA, category);
    assert.equal(await ticketVisible(U.admin, t), 1, `the school admin cannot see a ${category} ticket`);
    assert.equal(await ticketVisible(U.bursar, t), 0, `the bursar can read a ${category} ticket`);
  }
});

test("K9 an 'other' ticket reaches the headmaster", async () => {
  const t = await ticketIn(U.parentB, "other");
  assert.equal(await ticketVisible(U.owner, t), 1, "the headmaster cannot see an 'other' ticket");
  assert.equal(await ticketVisible(U.bursar, t), 0, "the bursar can read an 'other' ticket");
  assert.equal(await ticketVisible(U.admin, t), 1, "the school admin lost the whole queue");
});

test("K10 the author always sees their own ticket whatever the category", async () => {
  for (const category of ["billing", "technical", "training", "other"]) {
    const t = await ticketIn(U.parentA, category);
    assert.equal(await ticketVisible(U.parentA, t), 1, `a parent cannot see their own ${category} ticket`);
  }
});

test("K11 replies follow the ticket's routing, not the replier's presence", async () => {
  const t = await ticketIn(U.parentA, "billing");
  const reply = (await as(U.bursar,
    "insert into public.ticket_replies (school_id,ticket_id,author_user_id,body) values ($1,$2,$3,'Checked the ledger') returning id",
    [A, t, U.bursar])).rows[0].id;
  const seen = async (u) => (await as(u, "select count(*)::int n from public.ticket_replies where id=$1", [reply])).rows[0].n;
  assert.equal(await seen(U.parentA), 1, "the author cannot read the reply to their ticket");
  assert.equal(await seen(U.teacher), 0, "a teacher can read a bursar's reply on a billing ticket");
});
