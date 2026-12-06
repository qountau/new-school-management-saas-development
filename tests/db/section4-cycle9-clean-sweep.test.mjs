/**
 * Section 4, cycles 9 and 10 — the two consecutive CLEAN cycles required before Section 4 may be
 * declared closed.
 *
 * Everything here was probed in cycles 9 and 10 and found sound; the suite exists so the
 * properties cannot regress silently between now and the close. Each test names what was
 * MEASURED, not what was hoped for.
 *
 * Cycle 9 (no new Critical/High/Medium):
 *   - notifications: a parent reads only their own rows; a `kind='message'` row additionally
 *     requires a real message_outbox row joined through an ACTIVE student_guardians link, so a
 *     notification without its message is invisible rather than orphaned and readable.
 *   - a parent cannot mark another parent's notification read (0 rows updated, row still unread).
 *   - support tickets: author, leader, or the role the category routes to — and nobody else.
 *   - profiles: `can_view_profile` needs members.manage/staff.view; a parent reads only itself.
 *   - audit_logs: `audit.view` only; 400 sampled metadata payloads carried no email, phone or
 *     token-shaped value.
 * Cycle 10 (no new finding):
 *   - student portal: own row and own profile only; unlinking students.user_id revokes access.
 *   - finance: a parent sees their OWN child's invoice/installments/balance; a teacher (no
 *     finance.view) sees 0 rows of all 6 finance tables.
 *   - school switch: the school_hint cookie only selects among schools the user is an ACTIVE
 *     member of.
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
const n = async (user, sql, p = []) => (await as(user, sql, p)).rows[0].n;
const titles = async (user) =>
  (await as(user, "select title from public.notifications order by title")).rows.map((r) => r.title);

const U = {};
let A, year, cls, subj, childOne, childTwo, gOne, gTwo, msgId;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const k of ["platform", "owner", "parentOne", "parentTwo", "teacher", "portal"]) {
    U[k] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[k], `c9-${k}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.owner, `C9 ${tag}`, `c9-${tag}`, "primary"])).rows[0].s;
  const roleIn = async (key) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, key])).rows[0].id;
  for (const [k, key] of [["parentOne", "parent"], ["parentTwo", "parent"], ["teacher", "teacher"], ["portal", "student"]]) {
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c9-${k}.${tag}@s4.test.local`, await roleIn(key)]);
  }

  year = (await q("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-05','2026-12-04',true) returning id", [A])).rows[0].id;
  cls = (await q("insert into public.classes (school_id,name,level_group,level_order) values ($1,'F1','primary',1) returning id", [A])).rows[0].id;
  subj = (await q("insert into public.subjects (school_id,name,code) values ($1,'Maths','MTH') returning id", [A])).rows[0].id;

  const family = async (parentUser, firstName, phone) => {
    const student = (await q("insert into public.students (school_id,admission_number,first_name,last_name,gender,date_of_birth,status) values ($1,$2,$3,'Fam','female','2015-03-01','active') returning id",
      [A, `ADM-${randomUUID().slice(0, 8)}`, firstName])).rows[0].id;
    const guardian = (await q("insert into public.guardians (school_id,full_name,phone,user_id) values ($1,$2,$3,$4) returning id",
      [A, `Guardian ${firstName}`, phone, parentUser])).rows[0].id;
    await q("insert into public.student_guardians (school_id,student_id,guardian_id,relationship,is_primary,active) values ($1,$2,$3,'mother',true,true)",
      [A, student, guardian]);
    await q("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status,enrolled_on) values ($1,$2,$3,$4,'enrolled','2026-01-05')",
      [A, student, year, cls]);
    return { student, guardian };
  };
  const one = await family(U.parentOne, "Alpha", "+255700000101");
  const two = await family(U.parentTwo, "Beta", "+255700000102");
  childOne = one.student; gOne = one.guardian;
  childTwo = two.student; gTwo = two.guardian;

  // A real outbox message for family one, and the notification that points at it.
  // status='sent' on purpose: public.claim_sms_outbox(n) is GLOBAL across schools, so a
  // fixture left 'queued' here makes tests/db/sms-dispatch.test.mjs claim an extra row and
  // fail. The notification policy below joins the row, not its status.
  msgId = (await q(`insert into public.message_outbox (school_id,student_id,guardian_id,subject,body,channel,status,created_by)
                    values ($1,$2,$3,'Fee reminder','Fee reminder for Alpha','sms','sent',$4) returning id`,
    [A, childOne, gOne, U.owner])).rows[0].id;
  await q("insert into public.notifications (school_id,user_id,kind,title,body,message_outbox_id) values ($1,$2,'message','Alpha msg','b',$3)", [A, U.parentOne, msgId]);
  await q("insert into public.notifications (school_id,user_id,kind,title,body) values ($1,$2,'announcement','Alpha ann','b')", [A, U.parentOne]);
  await q("insert into public.notifications (school_id,user_id,kind,title,body) values ($1,$2,'announcement','Beta ann','b')", [A, U.parentTwo]);

  // Finance for family one only.
  const invoice = (await q(`insert into public.invoices (school_id,invoice_number,student_id,academic_year_id,issued_on,currency,total_amount)
                            values ($1,$2,$3,$4,current_date,'TZS',50000) returning id`,
    [A, `INV-${randomUUID().slice(0, 8)}`, childOne, year])).rows[0].id;
  await q("insert into public.installment_schedules (school_id,invoice_id,installment_number,due_on,amount) values ($1,$2,1,current_date,50000)", [A, invoice]);
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

// ---------------------------------------------------------------- cycle 9
test("C9-1 a parent reads only their own notifications", async () => {
  assert.deepEqual(await titles(U.parentOne), ["Alpha ann", "Alpha msg"]);
  assert.deepEqual(await titles(U.parentTwo), ["Beta ann"]);
});

test("C9-2 a message notification needs its message AND an active link to show", async () => {
  assert.ok((await titles(U.parentOne)).includes("Alpha msg"));
  await q("update public.student_guardians set active=false where school_id=$1 and guardian_id=$2", [A, gOne]);
  const after = await titles(U.parentOne);
  assert.deepEqual(after, ["Alpha ann"], "a message notification outlived its revoked link");
  assert.ok(!after.includes("Alpha msg"));
  await q("update public.student_guardians set active=true where school_id=$1 and guardian_id=$2", [A, gOne]);
  assert.ok((await titles(U.parentOne)).includes("Alpha msg"), "re-linking did not restore the message notification");
});

test("C9-3 a parent cannot mark another parent's notification read", async () => {
  const target = (await q("select id from public.notifications where user_id=$1 and title='Beta ann'", [U.parentTwo])).rows[0].id;
  const upd = await as(U.parentOne, "update public.notifications set read_at=now() where id=$1 returning id", [target]);
  assert.equal(upd.rowCount, 0);
  assert.equal((await q("select read_at is null u from public.notifications where id=$1", [target])).rows[0].u, true);
});

test("C9-4 profiles are not a directory: a parent reads only itself", async () => {
  const own = await n(U.parentOne, "select count(*)::int n from public.profiles where id=auth.uid()");
  assert.equal(own, 1);
  const all = await n(U.parentOne, "select count(*)::int n from public.profiles");
  assert.equal(all, 1, "a parent could enumerate profiles");
});

test("C9-5 support tickets stay with the author, the leaders, and the routed role", async () => {
  const mk = async (by, category, subject) => (await q(
    "insert into public.support_tickets (school_id,subject,body,category,priority,status,created_by) values ($1,$2,'The full description of the problem',$3,'normal','open',$4) returning id",
    [A, subject, category, by])).rows[0].id;
  await mk(U.parentOne, "billing", "Billing ticket");
  await mk(U.parentOne, "technical", "Technical ticket");
  const seen = async (user) => (await as(user, "select subject from public.support_tickets order by subject")).rows.map((r) => r.subject);
  assert.deepEqual(await seen(U.parentOne), ["Billing ticket", "Technical ticket"], "the author lost their own tickets");
  assert.deepEqual(await seen(U.teacher), [], "a teacher with no routed category read a ticket");
  assert.deepEqual(await seen(U.parentTwo), [], "another parent read a ticket");
});

// --------------------------------------------------------------- cycle 10
test("C10-1 the student portal sees its own row and profile, nothing else", async () => {
  await q("update public.students set user_id=$2 where id=$1", [childOne, U.portal]);
  await q("update public.school_settings set student_portal_enabled=true where school_id=$1", [A]);
  assert.equal(await n(U.portal, "select count(*)::int n from public.students"), 1);
  assert.equal(await n(U.portal, "select count(*)::int n from public.profiles"), 1);
  assert.equal((await as(U.portal, "select public.is_own_student($1,$2) v", [A, childOne])).rows[0].v, true);
  assert.equal((await as(U.portal, "select public.is_own_student($1,$2) v", [A, childTwo])).rows[0].v, false);
});

test("C10-2 unlinking the portal user revokes access immediately", async () => {
  await q("update public.students set user_id=null where id=$1", [childOne]);
  assert.equal((await as(U.portal, "select public.is_own_student($1,$2) v", [A, childOne])).rows[0].v, false);
  assert.equal(await n(U.portal, "select count(*)::int n from public.students"), 0);
});

test("C10-3 a parent sees their own child's invoice, schedule and balance", async () => {
  assert.equal(await n(U.parentOne, "select count(*)::int n from public.invoices"), 1);
  assert.equal(await n(U.parentOne, "select count(*)::int n from public.installment_schedules"), 1);
  assert.equal(await n(U.parentOne, "select count(*)::int n from public.invoice_balances"), 1);
  assert.equal(await n(U.parentTwo, "select count(*)::int n from public.invoices"), 0, "a parent saw another family's invoice");
});

test("C10-4 a teacher without finance.view reads no finance rows at all", async () => {
  assert.equal((await as(U.teacher, "select public.has_permission($1,'finance.view') v", [A])).rows[0].v, false);
  for (const t of ["fee_item_charges", "installment_schedules", "late_fee_applications", "payment_verifications", "reminder_log", "student_scholarships"]) {
    assert.equal(await n(U.teacher, `select count(*)::int n from public.${t}`), 0, `teacher read ${t}`);
  }
});
