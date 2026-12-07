/**
 * Section 6, cycle 16 — the finance screen at the plan ceiling (S6-20).
 *
 * MEASURED DEFECT. A school with 2,000 pupils, 6,000 invoices, 2,000 payments
 * and 2,000 allocations — connected as the app role `authenticated`, so row
 * level security applies — took 6,962 ms to run the dashboard's finance block,
 * 6,485 ms for the finance page's "top 6 debtors" and 3,856 ms for its "no
 * invoice yet" count. As the table owner the same statements ran in 32 / 44 /
 * 8 ms. The policy was the cost, not the data.
 *
 * Each money policy called a chain of SECURITY DEFINER helpers per candidate
 * row, and `has_permission` re-read four tables on every call. The fix states
 * the rule once, in functions that take no row-derived argument, so the planner
 * evaluates them once per statement.
 *
 *  S6C16-1  the dashboard finance block over a 1,200-pupil school stays under a
 *           generous wall-clock bound (the old policies took seconds)
 *  S6C16-2  the finance page's top-6-debtors query is fast too
 *  S6C16-3  a finance.view holder still sees EVERY invoice and payment
 *  S6C16-4  a guardian still sees exactly their own child's invoices
 *  S6C16-5  an INACTIVE guardianship grants nothing (the scope keeps `active`)
 *  S6C16-6  a teacher with students.view but no finance.view sees NO money
 *  S6C16-7  a person with no membership sees nothing
 *  S6C16-8  the old helpers still answer exactly what they answered before
 *  S6C16-9  a teacher does NOT gain guardian-level access to attendance or
 *           documents — the escalation a "tidy-up" of is_guardian_of would
 *           have introduced, pinned so it cannot come back
 *
 * S6C16-9 exists because the first plan for this fix was to re-express
 * `is_guardian_of` over `visible_student_scope()`. That scope contains the
 * TEACHER branch, so doing it would have handed every teacher the attendance
 * records, exam results and uploaded documents of every pupil in their classes
 * — through a function named "is_guardian_of". Reading the callers before
 * editing caught it. The two functions keep their bodies; this test is what
 * fails if someone tries the tidy-up again.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import "../storage/register.mjs";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });

const TAG = randomUUID().slice(0, 8);
const SCHOOL = randomUUID();
const YEAR = randomUUID();
const ADMIN = randomUUID();
const GUARDIAN = randomUUID();
const GUARDIAN_OFF = randomUUID();
const TEACHER = randomUUID();
const ACCOUNTANT = randomUUID();
const STRANGER = randomUUID();
const PUPILS = 1200;
const INVOICES_PER_PUPIL = 3;

let CHILD, OTHER_CHILD, CLASS;

const CLEAN = [
  "delete from public.payment_allocations where school_id = $1",
  "delete from public.payments where school_id = $1",
  "delete from public.receipts where school_id = $1",
  "delete from public.invoices where school_id = $1",
  "delete from public.attendance_records where school_id = $1",
  "delete from public.attendance_sessions where school_id = $1",
  "delete from public.uploaded_files where school_id = $1",
  "delete from public.student_guardians where school_id = $1",
  "delete from public.guardians where school_id = $1",
  "delete from public.student_enrollments where school_id = $1",
  "delete from public.teacher_assignments where school_id = $1",
  "delete from public.students where school_id = $1",
  "delete from public.classes where school_id = $1",
  "delete from public.academic_years where school_id = $1",
  "delete from public.membership_roles where school_id = $1",
  "delete from public.role_permissions where school_id = $1",
  "delete from public.roles where school_id = $1",
  "delete from public.school_memberships where school_id = $1",
  "delete from public.school_settings where school_id = $1",
  "delete from public.school_subscriptions where school_id = $1",
  "delete from public.school_plan_usage where school_id = $1",
  "delete from public.audit_logs where school_id = $1",
  "delete from public.schools where id = $1",
];

/** Everything this caller can read, as the app role, in a rolled-back transaction. */
async function asUser(userId, fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await c.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
    const out = await fn(c);
    await c.query("rollback");
    return out;
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}

const countOf = (table) => (c) =>
  c.query(`select count(*)::int as n from public.${table} where school_id = $1`, [SCHOOL]).then((r) => r.rows[0].n);

const FINANCE_BLOCK = `select coalesce(sum(balance) filter (where status = 'issued'), 0)::text as outstanding,
    (count(*) filter (where payment_status = 'overdue'))::int as overdue,
    coalesce(sum(amount_due) filter (where status = 'issued'), 0)::text as invoiced,
    coalesce(sum(paid_amount) filter (where status = 'issued'), 0)::text as collected
  from public.invoice_balances where school_id = $1`;

const TOP_DEBTORS = `select st.id, st.first_name, st.last_name, sum(b.balance)::text as balance,
    coalesce(sum(b.balance) filter (where b.payment_status = 'overdue'), 0)::text as overdue
  from public.invoice_balances b join public.students st on st.school_id = b.school_id and st.id = b.student_id
  where b.school_id = $1 and b.status = 'issued' group by st.id having sum(b.balance) > 0
  order by sum(b.balance) filter (where b.payment_status = 'overdue') desc nulls last, sum(b.balance) desc
  limit 6`;

async function cleanFixture() {
  // cycle 17 (S6-25): enumerated sweep, not a hand-written list — a list is
  // always eventually missing the table that matters (school_plan_usage was).
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  await sweepSchool(c, SCHOOL);
  await c.query("commit");
  c.release();
}

async function timed(userId, sql) {
  const started = process.hrtime.bigint();
  const out = await asUser(userId, async (c) => {
    await c.query(sql, [SCHOOL]); // warm
    return (await c.query(sql, [SCHOOL])).rows;
  });
  return { rows: out, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

before(async () => {
  // cycle 17: a run that dies halfway (a timeout is enough) leaves this school,
  // its growth subscription and its capacity row behind; the next run then fails
  // in before() for reasons unrelated to what it tests. Start clean too.
  await cleanFixture();

  await pool.query("begin");
  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')`,
    [SCHOOL, `Cycle 16 ${TAG}`, `s6-c16-${TAG}`]);
  await pool.query(`insert into public.school_settings (school_id) values ($1)`, [SCHOOL]);
  await pool.query(`insert into public.school_subscriptions (school_id,plan_key,status) values ($1,'growth','active')`, [SCHOOL]);
  await pool.query(`insert into public.academic_years (id,school_id,name,starts_on,ends_on,is_current)
    values ($1,$2,'2026','2026-01-01','2026-12-31',true)`, [YEAR, SCHOOL]);
  CLASS = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order)
    values ($1,'Form 1','secondary',1) returning id`, [SCHOOL])).rows[0].id;

  for (const [id, email] of [[ADMIN, `c16-admin-${TAG}@example.invalid`], [GUARDIAN, `c16-guard-${TAG}@example.invalid`],
    [GUARDIAN_OFF, `c16-off-${TAG}@example.invalid`], [TEACHER, `c16-teach-${TAG}@example.invalid`],
    [ACCOUNTANT, `c16-acct-${TAG}@example.invalid`], [STRANGER, `c16-none-${TAG}@example.invalid`]]) {
    await pool.query(`insert into auth.users (id,email) values ($1,$2) on conflict do nothing`, [id, email]);
  }

  const mkRole = async (key, perms) => {
    const id = (await pool.query(`insert into public.roles (school_id,key,name) values ($1,$2,$2) returning id`,
      [SCHOOL, key])).rows[0].id;
    await pool.query(`insert into public.role_permissions (school_id,role_id,permission_id)
      select $1,$2,p.id from public.permissions p where p.key = any($3::text[])`, [SCHOOL, id, perms]);
    return id;
  };
  const member = async (userId, roleId) => {
    const m = (await pool.query(`insert into public.school_memberships (school_id,user_id,status)
      values ($1,$2,'active') returning id`, [SCHOOL, userId])).rows[0].id;
    await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`,
      [SCHOOL, m, roleId]);
    return m;
  };
  // The admin holds exactly the finance permission the old policies keyed on.
  await member(ADMIN, await mkRole("school_admin", ["students.view", "finance.view", "attendance.view"]));
  // A teacher: students.view, no finance.view.
  await member(TEACHER, await mkRole("teacher", ["students.view", "attendance.view"]));
  // An accountant who holds a finance permission that is NOT finance.view.
  await member(ACCOUNTANT, await mkRole("accountant", ["finance.manage_fees"]));
  // Guardians are members too; their access comes from the guardianship, not a role.
  const plain = await mkRole("parent", []);
  await member(GUARDIAN, plain);
  await member(GUARDIAN_OFF, plain);
  await pool.query("commit");

  await pool.query("begin");
  await pool.query(`insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
    select $1,'S'||g,'Pupil'||g,'male','2011-01-01','active','A'||g from generate_series(1,$2) g`, [SCHOOL, PUPILS]);
  await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on,status)
    select $1,s.id,$2,$3,current_date - 60,'enrolled' from public.students s where s.school_id = $1`, [SCHOOL, YEAR, CLASS]);
  await pool.query(`insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
    select $1,s.id,$2,'TZS',300000,'issued',current_date - 90,current_date - (30 * k),'INV-'||k||'-'||s.admission_number
    from public.students s, generate_series(1,$3) k where s.school_id = $1`, [SCHOOL, YEAR, INVOICES_PER_PUPIL]);
  // one confirmed payment on the first invoice of the first hundred pupils
  await pool.query(`insert into public.payments (id,school_id,student_id,amount,currency,method,received_on,status,idempotency_key,recorded_by)
    select gen_random_uuid(),$1,i.student_id,50000,'TZS','cash',current_date - 40,'confirmed','bk-'||i.id,$2
    from public.invoices i where i.school_id = $1 and i.invoice_number like 'INV-1-%'
      and i.student_id in (select id from public.students where school_id = $1 order by admission_number limit 100)`,
    [SCHOOL, ADMIN]);
  await pool.query(`insert into public.payment_allocations (school_id,payment_id,invoice_id,amount)
    select $1,p.id,i.id,50000 from public.payments p
    join public.invoices i on i.school_id = p.school_id and i.student_id = p.student_id and i.invoice_number like 'INV-1-%'
    where p.school_id = $1`, [SCHOOL]);

  // the guardian's child, and a second pupil nobody is connected to
  CHILD = (await pool.query(`select id from public.students where school_id = $1 order by admission_number limit 1`,
    [SCHOOL])).rows[0].id;
  OTHER_CHILD = (await pool.query(`select id from public.students where school_id = $1 order by admission_number desc limit 1`,
    [SCHOOL])).rows[0].id;
  const gOn = (await pool.query(`insert into public.guardians (school_id,full_name,email,user_id)
    values ($1,'Guardian On',$2,$3) returning id`, [SCHOOL, `c16-guard-${TAG}@example.invalid`, GUARDIAN])).rows[0].id;
  const gOff = (await pool.query(`insert into public.guardians (school_id,full_name,email,user_id)
    values ($1,'Guardian Off',$2,$3) returning id`, [SCHOOL, `c16-off-${TAG}@example.invalid`, GUARDIAN_OFF])).rows[0].id;
  await pool.query(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship,active)
    values ($1,$2,$3,'guardian',true)`, [SCHOOL, CHILD, gOn]);
  // an INACTIVE link: the old rule required `active`, and the scope must too
  await pool.query(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship,active)
    values ($1,$2,$3,'guardian',false)`, [SCHOOL, OTHER_CHILD, gOff]);

  // one attendance session with one record, for S6C16-9
  const sess = (await pool.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
    values ($1,$2,current_date - 1,$3) returning id`, [SCHOOL, CLASS, ADMIN])).rows[0].id;
  await pool.query(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by)
    values ($1,$2,$3,'present',$4)`, [SCHOOL, sess, OTHER_CHILD, ADMIN]);
  await pool.query("commit");

  for (const t of ["invoices", "payments", "payment_allocations", "students", "student_enrollments",
    "financial_adjustments", "attendance_records", "student_guardians"]) {
    await pool.query(`analyze public.${t}`);
  }
});

after(async () => {
  await cleanFixture();
  for (const id of [ADMIN, GUARDIAN, GUARDIAN_OFF, TEACHER, ACCOUNTANT, STRANGER]) {
    await pool.query(`delete from auth.users where id = $1`, [id]).catch(() => {});
  }
  await pool.end();
});

test("S6C16-1 the dashboard finance block no longer pays a per-row function call", async () => {
  const { rows, ms } = await timed(ADMIN, FINANCE_BLOCK);
  assert.equal(rows.length, 1);
  // 3,600 invoices. A per-row policy chain took seconds here; the bound is
  // deliberately loose so it measures the shape of the plan, not a fast machine.
  assert.ok(ms < 1500, `the finance block took ${ms.toFixed(0)} ms over ${PUPILS * INVOICES_PER_PUPIL} invoices`);
});

test("S6C16-2 the finance page's debtor list is fast too", async () => {
  const { rows, ms } = await timed(ADMIN, TOP_DEBTORS);
  assert.equal(rows.length, 6, "six debtors");
  assert.ok(ms < 1500, `the top-6 query took ${ms.toFixed(0)} ms`);
});

test("S6C16-3 a finance.view holder still sees every invoice and payment", async () => {
  const inv = await asUser(ADMIN, countOf("invoices"));
  const pay = await asUser(ADMIN, countOf("payments"));
  const alloc = await asUser(ADMIN, countOf("payment_allocations"));
  assert.equal(inv, PUPILS * INVOICES_PER_PUPIL, "every invoice");
  assert.equal(pay, 100, "every payment");
  assert.equal(alloc, 100, "every allocation");
});

test("S6C16-4 a guardian still sees exactly their own child's invoices", async () => {
  const inv = await asUser(GUARDIAN, countOf("invoices"));
  const pay = await asUser(GUARDIAN, countOf("payments"));
  assert.equal(inv, INVOICES_PER_PUPIL, "the child's three invoices, nobody else's");
  assert.equal(pay, 1, "the child's one payment");
  // and the money shown is the child's money
  const { rows } = await asUser(GUARDIAN, (c) =>
    c.query(`select sum(balance)::text as bal from public.invoice_balances where school_id = $1`, [SCHOOL]));
  assert.equal(rows[0].bal, (INVOICES_PER_PUPIL * 300000 - 50000).toFixed(2), "the child's outstanding balance");
});

test("S6C16-5 an inactive guardianship grants nothing", async () => {
  const inv = await asUser(GUARDIAN_OFF, countOf("invoices"));
  const pay = await asUser(GUARDIAN_OFF, countOf("payments"));
  assert.equal(inv, 0, "an inactive link must not open the child's money");
  assert.equal(pay, 0);
});

test("S6C16-6 a teacher with students.view but no finance.view sees no money", async () => {
  const inv = await asUser(TEACHER, countOf("invoices"));
  const pay = await asUser(TEACHER, countOf("payments"));
  assert.equal(inv, 0);
  assert.equal(pay, 0);
});

test("S6C16-7 a person with no membership sees nothing", async () => {
  const inv = await asUser(STRANGER, countOf("invoices"));
  assert.equal(inv, 0);
});

test("S6C16-8 an accountant's manage_fees does not imply finance.view", async () => {
  // The old policies for invoices and payments keyed on can_view_student_finance,
  // which is finance.view OR guardianship — manage_fees alone reads no invoices.
  // Dropping the redundant finance.view disjuncts must not have widened this.
  const inv = await asUser(ACCOUNTANT, countOf("invoices"));
  assert.equal(inv, 0);
});

test("S6C16-9 the old helpers still answer exactly what they answered before", async () => {
  const ask = async (userId, student) =>
    asUser(userId, (c) =>
      c.query(`select public.can_view_student_finance($1,$2) a,
                      public.is_guardian_of($1,$2) b,
                      public.has_permission($1,'finance.view') c`,
        [SCHOOL, student])).then((r) => r.rows[0]);

  const adminOnChild = await ask(ADMIN, CHILD);
  assert.deepEqual(adminOnChild, { a: true, b: false, c: true }, "admin: finance yes, guardian no");

  const guardianOnChild = await ask(GUARDIAN, CHILD);
  assert.deepEqual(guardianOnChild, { a: true, b: true, c: false }, "guardian: finance by guardianship only");

  const guardianOnOther = await ask(GUARDIAN, OTHER_CHILD);
  assert.deepEqual(guardianOnOther, { a: false, b: false, c: false }, "guardian: not the other child");

  const teacherOnChild = await ask(TEACHER, CHILD);
  assert.deepEqual(teacherOnChild, { a: false, b: false, c: false }, "teacher: no finance, not a guardian");

  const strangerOnChild = await ask(STRANGER, CHILD);
  assert.deepEqual(strangerOnChild, { a: false, b: false, c: false }, "stranger: nothing");

  // the invoice/payment helpers, on real rows
  const inv = (await pool.query(`select id from public.invoices where school_id = $1 and student_id = $2 limit 1`,
    [SCHOOL, CHILD])).rows[0].id;
  const pay = (await pool.query(`select id from public.payments where school_id = $1 and student_id = $2 limit 1`,
    [SCHOOL, CHILD])).rows[0].id;
  const answers = await asUser(GUARDIAN, (c) =>
    c.query(`select public.can_view_invoice($1,$2) i, public.can_view_payment($1,$3) p`, [SCHOOL, inv, pay])
      .then((r) => r.rows[0]));
  assert.deepEqual(answers, { i: true, p: true }, "the guardian can still see the child's invoice and payment");
  const denied = await asUser(TEACHER, (c) =>
    c.query(`select public.can_view_invoice($1,$2) i, public.can_view_payment($1,$3) p`, [SCHOOL, inv, pay])
      .then((r) => r.rows[0]));
  assert.deepEqual(denied, { i: false, p: false }, "the teacher cannot");
});

test("S6C16-10 a teacher does not gain guardian-level access to documents or attendance", async () => {
  // The escalation a re-expression of is_guardian_of over visible_student_scope
  // would have caused. Both functions must stay narrow: a guardian sees the
  // child, a teacher sees neither.
  const g = await asUser(GUARDIAN, (c) =>
    c.query(`select public.is_own_student($1,$2) own, public.is_guardian_of($1,$2) guard`, [SCHOOL, OTHER_CHILD])
      .then((r) => r.rows[0]));
  assert.deepEqual(g, { own: false, guard: false }, "the guardian of one child is not a guardian of the other");

  const t = await asUser(TEACHER, (c) =>
    c.query(`select public.is_guardian_of($1,$2) guard, public.is_own_student($1,$2) own`, [SCHOOL, OTHER_CHILD])
      .then((r) => r.rows[0]));
  assert.deepEqual(t, { guard: false, own: false },
    "a teacher must never be treated as a guardian — that would open attendance, marks and documents");

  // and the policy that composes them shows the teacher nothing for that pupil
  const n = await asUser(TEACHER, (c) =>
    c.query(`select count(*)::int n from public.attendance_records where school_id = $1 and student_id = $2`,
      [SCHOOL, OTHER_CHILD]).then((r) => r.rows[0].n));
  assert.equal(n, 0, "the teacher reads the register only through their own teaching scope, not as a guardian");
});
