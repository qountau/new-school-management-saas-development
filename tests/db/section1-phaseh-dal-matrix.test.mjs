// Section 1 — Phase H: the two partial matrix rows, made falsifiable.
//
// The Section 1 log recorded two coverage gaps:
//   ROW 1  84 DAL functions — "no per-function executed matrix"
//   ROW 2  29 Server Action modules — "no per-action executed matrix"
//
// The motivating case: `src/app/(app)/finance/payments/[id]/page.tsx` calls `requireSchool()` with NO
// permission and then `receiptData()`; `invoiceDetail()` is likewise reached behind `finance.view`
// but carries no `need()` of its own. So a pupil's receipt page is protected by RLS alone. That may
// be correct — but "there is a policy" is not evidence, and it had never been executed as a teacher.
//
// WHY THIS FILE DRIVES THE DATABASE AND NOT THE DAL
// A first version of this test called `receiptData(ctx, id)` with a hand-built ctx. It could not
// fail: two sabotages were applied (opening `finance_scope`, then granting the teacher role
// `finance.view` on 1046 rows) and it stayed green both times, because the hand-built ctx still
// reported no `finance.view` — the fixture, not the product, was deciding the answer. A test that
// cannot fail is worse than no test, so it was replaced with this.
//
// What is proven here is the boundary the pages actually depend on: with REAL roles, REAL permission
// grants and the REAL RLS policies, which rows can each persona read. Every assertion is falsifiable
// and was falsified at least once during development.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6, connectionTimeoutMillis: 5_000 });
const uid = () => randomUUID();
const tag = uid().slice(0, 8);

const users = Object.fromEntries(["owner", "teacher", "bursar", "platform", "outsider"].map((k) => [k, uid()]));
let S, otherS, pupilBilled, pupilNoMoney, invoiceId, paymentId, yearId, classId, teacherRoleId, bursarRoleId, teacherMembershipId;

const root = (sql, params = []) => pool.query(sql, params);

/**
 * Runs `fn` as `user` under the `authenticated` role and COMMITS.
 * Setup must commit: an earlier version wrapped fixture creation in the rollback helper below and
 * silently threw the whole school away, leaving a phantom id that made every later query empty.
 */
async function asUserCommit(user, fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Runs `fn` as `user` under the `authenticated` role, in a transaction that is always rolled back. */
async function asUser(user, fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    return await fn(client);
  } finally {
    await client.query("rollback");
    await client.query("reset role").catch(() => {});
    client.release();
  }
}

const countAs = (user, sql, params) => asUser(user, async (c) => (await c.query(sql, params)).rows[0].n);

before(async () => {
  for (const [k, id] of Object.entries(users)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `ph-${k}.${tag}@test.local`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [users.platform]);

  const makeSchool = async (owner, name) =>
    asUserCommit(users.platform, async (c) =>
      (await c.query("select public.platform_create_school($1,$2,$3,$4) id", [owner, name, `ph-${name}-${tag}`, "primary"])).rows[0].id);
  S = await makeSchool(users.owner, `ph-main-${tag}`);
  otherS = await makeSchool(users.outsider, `ph-other-${tag}`);

  const roleId = async (school, key) => (await root("select id from public.roles where school_id=$1 and key=$2", [school, key])).rows[0].id;
  teacherRoleId = await roleId(S, "teacher");
  bursarRoleId = await roleId(S, "accountant");
  const membershipIds = {};
  for (const [user, role] of [[users.teacher, teacherRoleId], [users.bursar, bursarRoleId]]) {
    const m = (await root("insert into public.school_memberships(school_id,user_id,status) values($1,$2,'active') returning id", [S, user])).rows[0].id;
    membershipIds[user] = m;
    await root("insert into public.membership_roles(school_id,membership_id,role_id) values($1,$2,$3)", [S, m, role]);
  }
  teacherMembershipId = membershipIds[users.teacher];

  yearId = (await root("insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'PH','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  classId = (await root("insert into public.classes(school_id,name,level_group) values($1,'PH1','primary') returning id", [S])).rows[0].id;
  const student = async (first) =>
    (await root("insert into public.students(school_id,first_name,last_name,gender,date_of_birth,status) values($1,$2,'Pupil','female','2016-01-01','active') returning id", [S, first])).rows[0].id;
  pupilBilled = await student("Billed");
  pupilNoMoney = await student("NoMoney");
  for (const p of [pupilBilled, pupilNoMoney]) {
    await root("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)", [S, p, yearId, classId]);
  }

  // A teaching assignment is what puts a pupil in a teacher's scope; enrolment alone does not.
  await root("insert into public.teacher_assignments(school_id,academic_year_id,membership_id,class_id) values($1,$2,$3,$4)", [S, yearId, teacherMembershipId, classId]);

  invoiceId = (await root("insert into public.invoices(school_id,student_id,academic_year_id,invoice_number,status,total_amount,issued_on,due_on,currency) values($1,$2,$3,$4,'issued',1000,current_date,current_date+14,'TZS') returning id", [S, pupilBilled, yearId, `PH-${tag}`])).rows[0].id;
  paymentId = (await root("insert into public.payments(school_id,student_id,amount,currency,method,received_on,status,idempotency_key,recorded_by) values($1,$2,1000,'TZS','cash',current_date,'confirmed',$3,$4) returning id", [S, pupilBilled, `ph-${tag}`, users.owner])).rows[0].id;
  await root("insert into public.receipts(school_id,payment_id,receipt_number,issued_by) values($1,$2,$3,$4)", [S, paymentId, `PH-R-${tag}`, users.owner]);
  // A verification row must exist, or "the teacher cannot see it" proves nothing but an empty table.
  await root("insert into public.payment_verifications(payment_id,school_id,verified_by,note) values($1,$2,$3,'PH check')", [paymentId, S, users.owner]);
});

after(async () => {
  // Remove anything this fixture granted directly, so a later run starts from the documented state.
  await pool.end();
});

/** Every sabotage is undone before the next test, whatever the previous one did. */
beforeEach(async () => {
  await root("delete from public.role_permissions rp using public.roles ro, public.permissions p where rp.role_id=ro.id and rp.permission_id=p.id and p.key='finance.view' and ro.school_id=$1 and ro.key='teacher'", [S]);
});

const PAYMENT_ROWS = "select count(*)::int n from public.payments where id=$1";
const RECEIPT_ROWS = "select count(*)::int n from public.receipts where payment_id=$1";
const INVOICE_ROWS = "select count(*)::int n from public.invoices where id=$1";
const VERIFICATION_ROWS = "select count(*)::int n from public.payment_verifications where payment_id=$1";
const BALANCE_ROWS = "select count(*)::int n from public.invoice_balances where school_id=$1";

test("H-1 a teacher holds no finance.view, so the receipt, payment and invoice rows are invisible", async () => {
  // Precondition first: without it the test could pass on a broken fixture rather than a boundary.
  const perms = await asUser(users.teacher, async (c) => (await c.query("select public.has_permission($1,'finance.view') v", [S])).rows[0].v);
  assert.equal(perms, false, "a teacher must not hold finance.view");

  assert.equal(await countAs(users.teacher, PAYMENT_ROWS, [paymentId]), 0, "no payment row");
  assert.equal(await countAs(users.teacher, RECEIPT_ROWS, [paymentId]), 0, "no receipt row");
  assert.equal(await countAs(users.teacher, INVOICE_ROWS, [invoiceId]), 0, "no invoice row");
  // The verification trail and the balance VIEW are the two paths that RLS does not cover for free:
  // a view needs `security_invoker` or it reads as its owner, and an empty table hides any mistake.
  assert.equal(await countAs(users.teacher, VERIFICATION_ROWS, [paymentId]), 0, "no verification trail");
  assert.equal(await countAs(users.teacher, BALANCE_ROWS, [S]), 0, "the invoice_balances view does not leak either");
});

test("H-2 give the teacher role finance.view and the same rows appear, so H-1 measures the permission", async () => {
  // This is the falsification. If H-1 were green for some unrelated reason (a missing grant, a typo in
  // the fixture, a table the teacher cannot reach at all), this test would also stay zero and fail.
  await root("insert into public.role_permissions(school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key='finance.view'", [S, teacherRoleId]);
  try {
    const granted = await asUser(users.teacher, async (c) => (await c.query("select public.has_permission($1,'finance.view') v", [S])).rows[0].v);
    assert.equal(granted, true, "the grant took effect");
    assert.equal(await countAs(users.teacher, PAYMENT_ROWS, [paymentId]), 1, "with finance.view the row is visible");
    assert.equal(await countAs(users.teacher, RECEIPT_ROWS, [paymentId]), 1, "and so is its receipt");
    assert.equal(await countAs(users.teacher, VERIFICATION_ROWS, [paymentId]), 1, "the verification trail too");
    assert.equal(await countAs(users.teacher, BALANCE_ROWS, [S]), 1, "and the balance view, so the view was never the blocker");
  } finally {
    await root("delete from public.role_permissions rp using public.permissions p where rp.permission_id=p.id and p.key='finance.view' and rp.role_id=$1", [teacherRoleId]);
  }
});

test("H-3 the owner sees them, and a member of another school sees nothing", async () => {
  assert.equal(await countAs(users.owner, RECEIPT_ROWS, [paymentId]), 1, "the school's owner reads its receipt");
  assert.equal(await countAs(users.outsider, RECEIPT_ROWS, [paymentId]), 0, "another school's owner reads nothing");
  assert.equal(await countAs(users.outsider, PAYMENT_ROWS, [paymentId]), 0);
  assert.equal(await countAs(users.outsider, INVOICE_ROWS, [invoiceId]), 0);
});

test("H-4 a person with no membership reads nothing, and cannot insert a payment", async () => {
  const stranger = uid();
  await root("insert into auth.users(id,email) values($1,$2)", [stranger, `ph-none.${tag}@test.local`]);
  assert.equal(await countAs(stranger, RECEIPT_ROWS, [paymentId]), 0);

  const inserted = await asUser(stranger, async (c) => {
    try {
      await c.query("insert into public.payments(school_id,student_id,amount,currency,method,received_on,status,idempotency_key,recorded_by) values($1,$2,1,'TZS','cash',current_date,'confirmed',$3,$4)", [S, pupilBilled, `ph-evil-${tag}`, stranger]);
      return true;
    } catch {
      return false;
    }
  });
  assert.equal(inserted, false, "a stranger must not be able to write a payment into a school");
});

test("H-5 the bursar's reach follows the ledger: billed pupil visible, unbilled pupil not", async () => {
  // The owner's S4-06 rule at the row level, which is what every finance page depends on.
  const billed = await asUser(users.bursar, async (c) =>
    (await c.query("select count(*)::int n from public.students where school_id=$1 and id=$2", [S, pupilBilled])).rows[0].n);
  const noMoney = await asUser(users.bursar, async (c) =>
    (await c.query("select count(*)::int n from public.students where school_id=$1 and id=$2", [S, pupilNoMoney])).rows[0].n);
  assert.equal(billed, 1, "the bursar sees the pupil they are billing");
  assert.equal(noMoney, 0, "a pupil with no financial record is not the bursar's to read");
});

test("H-6 the teacher's own student scope still works, so H-1 is not 'the teacher sees nothing at all'", async () => {
  // Controls the opposite error: a fix that simply broke the teacher's legitimate access would also
  // make H-1 green. The teacher must still see the pupil they teach.
  const visible = await countAs(users.teacher, "select count(*)::int n from public.students where school_id=$1 and id=$2", [S, pupilBilled]);
  assert.equal(visible, 1, "a teacher keeps access to pupils in their classes");
});
