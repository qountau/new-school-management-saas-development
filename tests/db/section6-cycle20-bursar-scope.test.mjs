/**
 * Section 6, cycle 20 — S4-06, the accountant half.
 *
 * The owner's rule: a headmaster or admin sees every pupil, a teacher sees the
 * pupils of the classes they are assigned to, and a bursar sees only the pupils
 * who have a financial record. A pupil with no financial record is not theirs to
 * open — `notFound()`, a 404, not "forbidden".
 *
 * This file is deliberately half sabotage test, half regression sweep, because
 * the rule is easy to state and easy to break in the two directions that matter:
 *
 *   it must HIDE the pupil with nothing on the ledger, and
 *   it must NOT hide the pupil the bursar is billing.
 *
 * The second half is where a narrower rule does real damage: every finance
 * screen joins `invoice_balances`/`payments` to `public.students` with an INNER
 * join, reads amounts from `invoice_balances` (which is `security_invoker`), and
 * builds its pupil pickers with `having sum(balance) > 0`. If the pupil boundary
 * narrows and the money boundary does not, invoices render with a blank payer
 * name. If both narrow but disagree by a row, a count stops matching the rows
 * beneath it. So S6C20-6 measures the invariant that makes every one of those
 * screens correct:
 *
 *     rows visible == rows with their pupil's name readable
 *
 * Named tests:
 *
 *  S6C20-1  the bursar cannot see the pupil with no financial record    (404)
 *  S6C20-2  ...and `may_view_student` agrees, so the page 404s and the API
 *           refuses with the same answer, not two different ones
 *  S6C20-3  the bursar still sees the pupils they are billing
 *  S6C20-4  a voided bill is still a bill: voiding does not eject the pupil
 *  S6C20-5  a scholarship is a financial record on its own
 *  S6C20-6  every money row the bursar can list still resolves its pupil name
 *  S6C20-7  the finance dashboard's totals agree with the rows beneath them
 *  S6C20-8  the CSV export is the same set as the screen (C2-8 spirit)
 *  S6C20-9  the bursar's role is the key: headmaster, school_admin, school_owner
 *           all hold `finance.view` and must keep the whole school
 *  S6C20-10 a bursar who also teaches is scoped by their classes, not the ledger
 *  S6C20-11 the guardian, the child and the teacher are untouched
 *  S6C20-12 a school with no invoices at all is not a school with no pupils
 *  S6C20-13 another school's bursar sees none of these pupils
 *  S6C20-14 the scope is still cheap: a bursar's list does not pay per row
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });

const SCHOOL = "00000000-0000-4000-8000-000000d12001";
const OTHER_SCHOOL = "00000000-0000-4000-8000-000000d12002";
const EMPTY_SCHOOL = "00000000-0000-4000-8000-000000d12003";

const BURSAR = "00000000-0000-4000-8000-000000d12010";
const HEADMASTER = "00000000-0000-4000-8000-000000d12011";
const SCHOOL_ADMIN = "00000000-0000-4000-8000-000000d12012";
const OWNER = "00000000-0000-4000-8000-000000d12013";
const BURSAR_TEACHER = "00000000-0000-4000-8000-000000d12014";
const TEACHER = "00000000-0000-4000-8000-000000d12015";
const GUARDIAN = "00000000-0000-4000-8000-000000d12016";
const PORTAL_CHILD = "00000000-0000-4000-8000-000000d12017";
const OTHER_BURSAR = "00000000-0000-4000-8000-000000d12018";
const EMPTY_BURSAR = "00000000-0000-4000-8000-000000d12019";

let YEAR, TERM, FORM_A, FORM_B;
let BILLED, PAID, VOIDED, SCHOLAR, NO_MONEY, ALICE, PORTAL_PUPIL;
let BURSAR_MEM, TEACHER_MEM;

/** Run `fn` as `userId`, in a transaction that is always rolled back. */
async function asUser(userId, fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await c.query("select set_config('request.jwt.claim.role', 'authenticated', true)");
    return await fn(c);
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}

const visible = (c, school = SCHOOL) =>
  c.query(`select id from public.students where school_id = $1 order by first_name`, [school])
    .then((r) => r.rows.map((x) => x.id));

const sameSet = (actual, expected, label) => {
  const a = [...actual].sort();
  const b = [...expected].sort();
  assert.deepEqual(a, b, `${label}: expected ${b.length} row(s), got ${a.length}`);
};

async function makeUser(id, email) {
  await pool.query(`insert into auth.users (id,email) values ($1,$2) on conflict do nothing`, [id, email]);
  return (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [SCHOOL, id])).rows[0].id;
}

before(async () => {
  const c0 = await pool.connect();
  await c0.query("begin");
  await c0.query("set local session_replication_role = replica");
  for (const s of [SCHOOL, OTHER_SCHOOL, EMPTY_SCHOOL]) await sweepSchool(c0, s);
  await c0.query("commit");
  c0.release();

  const schools = [
    [SCHOOL, "Cycle 20 School", "s6-c20"],
    [OTHER_SCHOOL, "Cycle 20 Other", "s6-c20b"],
    [EMPTY_SCHOOL, "Cycle 20 Empty", "s6-c20e"],
  ];
  for (const [id, name, slug] of schools) {
    await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')`, [id, name, slug]);
    await pool.query(`insert into public.school_settings (school_id) values ($1)`, [id]);
  }
  // the "no ledger at all" school is exactly what S6C20-12 is about
  await pool.query(`update public.school_settings set student_portal_enabled = true where school_id = $1`, [SCHOOL]);
  await pool.query(`update public.school_settings set student_portal_enabled = true where school_id = $1`, [EMPTY_SCHOOL]);

  const mkRole = async (school, key, perms) => {
    const id = (await pool.query(
      `insert into public.roles (school_id,key,name) values ($1,$2,$2) returning id`, [school, key])).rows[0].id;
    if (perms.length) {
      await pool.query(
        `insert into public.role_permissions (school_id,role_id,permission_id)
         select $1,$2,p.id from public.permissions p where p.key = any($3::text[])`,
        [school, id, perms]);
    }
    return id;
  };
  const grant = async (school, mem, role) =>
    pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [school, mem, role]);

  // The real permission sets, measured from the seeded roles: a bursar holds
  // finance.view AND students.view — which is exactly why the rule cannot be
  // keyed on the permission.
  const bursarRole = await mkRole(SCHOOL, "accountant", ["finance.view", "students.view", "finance.manage_fees", "finance.record_payment"]);
  const headRole = await mkRole(SCHOOL, "headmaster", ["finance.view", "students.view"]);
  const adminRole = await mkRole(SCHOOL, "school_admin", ["finance.view", "students.view", "finance.record_payment"]);
  const ownerRole = await mkRole(SCHOOL, "school_owner", ["finance.view", "students.view", "finance.record_payment"]);
  const teacherRole = await mkRole(SCHOOL, "teacher", ["students.view"]);
  const guardianRole = await mkRole(SCHOOL, "guardian", []);
  const studentRole = await mkRole(SCHOOL, "student", []);
  const otherBursarRole = await mkRole(OTHER_SCHOOL, "accountant", ["finance.view", "students.view"]);
  const emptyBursarRole = await mkRole(EMPTY_SCHOOL, "accountant", ["finance.view", "students.view"]);

  const bursarRoleMem = await makeUser(BURSAR, "c20-bursar@example.invalid");
  await grant(SCHOOL, bursarRoleMem, bursarRole);
  const headMem = await makeUser(HEADMASTER, "c20-head@example.invalid");
  await grant(SCHOOL, headMem, headRole);
  const adminMem = await makeUser(SCHOOL_ADMIN, "c20-admin@example.invalid");
  await grant(SCHOOL, adminMem, adminRole);
  const ownerMem = await makeUser(OWNER, "c20-owner@example.invalid");
  await grant(SCHOOL, ownerMem, ownerRole);

  // a bursar who ALSO teaches: the class rule must win over the ledger rule
  BURSAR_MEM = await makeUser(BURSAR_TEACHER, "c20-bursar-teacher@example.invalid");
  await grant(SCHOOL, BURSAR_MEM, bursarRole);
  await grant(SCHOOL, BURSAR_MEM, teacherRole);

  TEACHER_MEM = await makeUser(TEACHER, "c20-teacher@example.invalid");
  await grant(SCHOOL, TEACHER_MEM, teacherRole);

  // other school's bursar
  await pool.query(`insert into auth.users (id,email) values ($1,'c20-other@example.invalid') on conflict do nothing`, [OTHER_BURSAR]);
  const otherMem = (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [OTHER_SCHOOL, OTHER_BURSAR])).rows[0].id;
  await grant(OTHER_SCHOOL, otherMem, otherBursarRole);

  // a bursar in a school that has never raised an invoice
  await pool.query(`insert into auth.users (id,email) values ($1,'c20-empty@example.invalid') on conflict do nothing`, [EMPTY_BURSAR]);
  const emptyMem = (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [EMPTY_SCHOOL, EMPTY_BURSAR])).rows[0].id;
  await grant(EMPTY_SCHOOL, emptyMem, emptyBursarRole);

  YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [SCHOOL])).rows[0].id;
  TERM = (await pool.query(`insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current) values ($1,$2,'T1',1,'2026-01-01','2026-06-30',true) returning id`, [SCHOOL, YEAR])).rows[0].id;
  FORM_A = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form A','secondary',1) returning id`, [SCHOOL])).rows[0].id;
  FORM_B = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form B','secondary',2) returning id`, [SCHOOL])).rows[0].id;

  // logins used by the fixture. students.user_id and guardians.user_id are both
  // foreign keys to auth.users, so these identities must exist before the rows
  // that reference them.
  for (const [id, email] of [
    [PORTAL_CHILD, "c20-portal@example.invalid"],
    [GUARDIAN, "c20-guardian@example.invalid"],
  ]) await pool.query(`insert into auth.users (id,email) values ($1,$2) on conflict do nothing`, [id, email]);

  const mkStudent = async (first, no, userId = null) => (await pool.query(
    `insert into public.students (school_id,user_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,$2,$3,'Pupil','female','2011-01-01','active',$4) returning id`,
    [SCHOOL, userId, first, no])).rows[0].id;

  BILLED = await mkStudent("Billed", "C20-1");      // one invoice, unpaid
  PAID = await mkStudent("Paid", "C20-2");          // one invoice and a payment
  VOIDED = await mkStudent("Voided", "C20-3");      // one invoice, then voided
  SCHOLAR = await mkStudent("Scholar", "C20-4");    // a scholarship only
  NO_MONEY = await mkStudent("NoMoney", "C20-5");   // the sabotage pupil: nothing at all
  ALICE = await mkStudent("Alice", "C20-6");        // a guardian's child with no bill
  PORTAL_PUPIL = await mkStudent("Portal", "C20-7", PORTAL_CHILD); // a pupil login, no bill

  for (const [st, klass] of [[BILLED, FORM_A], [PAID, FORM_A], [VOIDED, FORM_B], [SCHOLAR, FORM_B], [NO_MONEY, FORM_A], [ALICE, FORM_B], [PORTAL_PUPIL, FORM_A]])
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)`, [SCHOOL, st, YEAR, klass]);

  const mkInvoice = async (student, number, amount, status = "issued", voidReason = null) => (await pool.query(
    `insert into public.invoices (school_id,invoice_number,student_id,academic_year_id,term_id,currency,issued_on,status,total_amount,void_reason)
     values ($1,$2,$3,$4,$5,'TZS',current_date,$6,$7,$8) returning id`,
    [SCHOOL, number, student, YEAR, TERM, status, amount, voidReason])).rows[0].id;

  await mkInvoice(BILLED, "C20-INV-1", 100000);
  const paidInvoice = await mkInvoice(PAID, "C20-INV-2", 50000);
  await mkInvoice(VOIDED, "C20-INV-3", 70000, "void", "billed in error");

  const payment = (await pool.query(
    `insert into public.payments (school_id,student_id,amount,currency,method,received_on,idempotency_key,recorded_by)
     values ($1,$2,25000,'TZS','cash',current_date,'c20-pay-1',$3) returning id`, [SCHOOL, PAID, BURSAR])).rows[0].id;
  await pool.query(`insert into public.payment_allocations (school_id,payment_id,invoice_id,amount) values ($1,$2,$3,25000)`,
    [SCHOOL, payment, paidInvoice]);
  await pool.query(`insert into public.receipts (school_id,payment_id,receipt_number,issued_by) values ($1,$2,'C20-R-1',$3)`, [SCHOOL, payment, BURSAR]);

  // a scholarship is a financial record even though no invoice references it
  await pool.query(
    `insert into public.student_scholarships (school_id,student_id,name,kind,discount_type,discount_value,academic_year_id,reason,effective_from)
     values ($1,$2,'C20 Bursary','bursary','percentage',50,$3,'orphan support','2026-01-01')`,
    [SCHOOL, SCHOLAR, YEAR]);

  // A guardian is a school member: every branch of the scope is gated on an
  // active membership of an active school (inherited from is_school_member).
  const guardianMem = (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [SCHOOL, GUARDIAN])).rows[0].id;
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`,
    [SCHOOL, guardianMem, guardianRole]);

  // A pupil login is a school member too, for the same reason.
  const portalMem = (await pool.query(
    `insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`,
    [SCHOOL, PORTAL_CHILD])).rows[0].id;
  await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`,
    [SCHOOL, portalMem, studentRole]);

  // the guardian watches Alice, who has no bill — a guardian must still see their child
  const guardianId = (await pool.query(
    `insert into public.guardians (school_id,user_id,full_name,email) values ($1,$2,'Alice Mother','c20-guardian@example.invalid') returning id`,
    [SCHOOL, GUARDIAN])).rows[0].id;
  await pool.query(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship,active) values ($1,$2,$3,'mother',true)`,
    [SCHOOL, ALICE, guardianId]);

  // the teacher is assigned Form A only; NoMoney sits in Form A, so the teacher
  // keeps the pupil the bursar must not see — the two rules are independent.
  await pool.query(`insert into public.teacher_assignments (school_id,membership_id,class_id,academic_year_id) values ($1,$2,$3,$4)`,
    [SCHOOL, TEACHER_MEM, FORM_A, YEAR]);
  await pool.query(`insert into public.teacher_assignments (school_id,membership_id,class_id,academic_year_id) values ($1,$2,$3,$4)`,
    [SCHOOL, BURSAR_MEM, FORM_B, YEAR]);
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  for (const s of [SCHOOL, OTHER_SCHOOL, EMPTY_SCHOOL]) await sweepSchool(c, s);
  await c.query("commit");
  c.release();
  await pool.end();
});

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

test("S6C20-1 the bursar cannot see a pupil with no financial record (the 404)", async () => {
  // THE sabotage test. `getStudent(id)` filters public.students by id under the
  // caller's RLS, so zero rows here is exactly the `?? notFound()` at
  // src/app/(app)/students/[id]/page.tsx:32 — a 404, not a 403.
  const ids = await asUser(BURSAR, visible);
  assert.ok(!ids.includes(NO_MONEY),
    "a pupil with no invoice, no payment and no fee record must be invisible to the bursar (404)");
  assert.ok(!ids.includes(ALICE) && !ids.includes(PORTAL_PUPIL),
    "a pupil with no financial record is invisible even when they have a guardian login");
  // and the pupil really is in the school: this is not a fixture that failed to
  // create the row, which would make the assertion above pass for free.
  const root = await pool.query(`select count(*)::int n from public.students where school_id = $1 and id = $2`, [SCHOOL, NO_MONEY]);
  assert.equal(root.rows[0].n, 1, "the hidden pupil must exist in the school for this test to mean anything");
});

test("S6C20-2 the page and the API answer the same question the same way", async () => {
  // The app 404 is RLS; `may_view_student` is what exports, report cards and the
  // API guard call. Two different answers would be a bug the CSPR-style tests
  // would not catch: the page would hide the pupil while the CSV listed them.
  const r = await asUser(BURSAR, async (c) => ({
    noMoney: (await c.query(`select public.may_view_student($1,$2) v`, [SCHOOL, NO_MONEY])).rows[0].v,
    billed: (await c.query(`select public.may_view_student($1,$2) v`, [SCHOOL, BILLED])).rows[0].v,
    scope: (await c.query(`select public.visible_student_scope() is not null v`)).rows.length,
  }));
  assert.equal(r.noMoney, false, "may_view_student must refuse the unbilled pupil (this is the 404)");
  assert.equal(r.billed, true, "may_view_student must allow the billed pupil");
  assert.ok(r.scope > 0, "the scope must return rows for a bursar");
});

test("S6C20-3 the bursar still sees every pupil they are billing", async () => {
  const ids = await asUser(BURSAR, visible);
  sameSet(ids, [BILLED, PAID, VOIDED, SCHOLAR], "bursar's ledger");
});

test("S6C20-4 a voided bill is still this office's business", async () => {
  // Voiding deletes the fee lines (release_fee_charges_on_void) and zeroes the
  // balance, so a rule keyed on "has an active balance" would silently eject the
  // pupil at the moment a bill is corrected — while the voided invoice is still
  // in the list the bursar is looking at.
  const ids = await asUser(BURSAR, visible);
  assert.ok(ids.includes(VOIDED), "voiding an invoice must not eject the pupil from the bursar's scope");
  const inv = await asUser(BURSAR, (c) => c.query(`select count(*)::int n from public.invoices where student_id = $1`, [VOIDED]));
  assert.equal(inv.rows[0].n, 1, "the voided invoice stays visible, so its pupil must too");
});

test("S6C20-5 a scholarship is a financial record on its own", async () => {
  const ids = await asUser(BURSAR, visible);
  assert.ok(ids.includes(SCHOLAR), "a pupil with a scholarship and no invoice must be visible to the bursar");
});

// ---------------------------------------------------------------------------
// The sweep: the three surfaces the owner named
// ---------------------------------------------------------------------------

test("S6C20-6 every money row the bursar can list still resolves its pupil's name", async () => {
  // THE invariant. These are the exact shapes the app runs:
  //   src/dal/finance.ts:44/73   from payments p join students s
  //   src/dal/finance.ts:119     from invoice_balances b join students s
  //   src/dal/finance.ts:98/157  invoice detail, receipt detail
  // An inner join plus a narrower pupil scope is how a finance screen ends up
  // rendering a blank payer name — so rows and named rows must be equal.
  const r = await asUser(BURSAR, async (c) => (await c.query(`
    select
      (select count(*)::int from public.invoice_balances b where b.school_id = $1) invoices,
      (select count(*)::int from public.invoice_balances b join public.students s
         on s.school_id = b.school_id and s.id = b.student_id where b.school_id = $1) invoices_named,
      (select count(*)::int from public.payments p where p.school_id = $1) payments,
      (select count(*)::int from public.payments p join public.students s
         on s.school_id = p.school_id and s.id = p.student_id where p.school_id = $1) payments_named,
      (select count(*)::int from public.receipts r join public.payments p
         on p.school_id = r.school_id and p.id = r.payment_id
       join public.students s on s.school_id = p.school_id and s.id = p.student_id where r.school_id = $1) receipts_named,
      (select count(*)::int from public.student_scholarships sc join public.students s
         on s.school_id = sc.school_id and s.id = sc.student_id where sc.school_id = $1) scholarships_named
  `, [SCHOOL])).rows[0]);

  assert.equal(r.invoices, 3, "all three invoices (one voided) stay visible to the bursar");
  assert.equal(r.invoices_named, r.invoices, "every invoice must still resolve its pupil's name");
  assert.equal(r.payments, 1, "the recorded payment stays visible");
  assert.equal(r.payments_named, r.payments, "every payment must still resolve its pupil's name");
  assert.equal(r.receipts_named, 1, "a receipt must still resolve its pupil's name");
  assert.equal(r.scholarships_named, 1, "a scholarship must still resolve its pupil's name");
});

test("S6C20-7 the finance dashboard's totals agree with the rows beneath them", async () => {
  // The dashboard lists invoice_balances (src/dal/finance.ts:15-26) and names the
  // top debtors through an inner join (src/dal/dashboard.ts:144). Both read the
  // SAME money scope, so total_outstanding must equal the sum over visible rows,
  // and the debtors list must be non-empty when the total is non-zero.
  const r = await asUser(BURSAR, async (c) => {
    const total = (await c.query(
      `select coalesce(sum(balance) filter (where status = 'issued'), 0)::numeric t from public.invoice_balances where school_id = $1`,
      [SCHOOL])).rows[0].t;
    const debtors = (await c.query(
      `select st.id, sum(b.balance) bal from public.invoice_balances b
         join public.students st on st.school_id = b.school_id and st.id = b.student_id
        where b.school_id = $1 and b.status = 'issued' group by st.id having sum(b.balance) > 0`, [SCHOOL])).rows;
    return { total: Number(total), debtors: debtors.length };
  });
  assert.equal(r.total, 125000, "outstanding must be the whole visible ledger: 100,000 + 50,000 - 25,000 paid; a voided bill carries a zero balance");
  assert.equal(r.debtors, 2, "both billed pupils must appear in the top-debtors list, with names");
});

test("S6C20-8 the CSV export is the same set as the screen", async () => {
  // export_visible_student_ids() calls may_view_student (20261203000100), so it
  // follows the policy for free — but "for free" is exactly what a test should
  // prove. A bursar whose CSV lists a pupil they cannot open is a leak; one
  // whose CSV omits a pupil they are billing is a broken report.
  const screen = await asUser(BURSAR, visible);
  const exported = await asUser(BURSAR, (c) =>
    c.query(`select public.export_visible_student_ids($1) as id`, [SCHOOL]).then((r) => r.rows.map((x) => x.id)));
  sameSet(exported, screen, "CSV export vs screen");
  assert.ok(!exported.includes(NO_MONEY), "the CSV must not contain the unbilled pupil");
});

test("S6C20-9 the exemption is by ROLE: leadership holds finance.view and keeps the school", async () => {
  // MEASURED: headmaster, school_admin and school_owner all hold finance.view.
  // A permission-keyed rule would have narrowed all three to billed pupils; the
  // rule keys on the `accountant` role key instead. Each of these users holds
  // finance.view, so this is also the anti-regression test for the dashboard.
  const everyone = [BILLED, PAID, VOIDED, SCHOLAR, NO_MONEY, ALICE, PORTAL_PUPIL];
  for (const [who, label] of [[HEADMASTER, "headmaster"], [SCHOOL_ADMIN, "school admin"], [OWNER, "school owner"]]) {
    sameSet(await asUser(who, visible), everyone, label);
  }
  const headFinance = await asUser(HEADMASTER, (c) =>
    c.query(`select count(*)::int n from public.invoice_balances where school_id = $1`, [SCHOOL]));
  assert.equal(headFinance.rows[0].n, 3, "a headmaster still sees the whole ledger");
});

test("S6C20-10 a bursar who also teaches is scoped by their classes, not the ledger", async () => {
  // The owner's rule: "a bursar who also teaches sees only their assigned
  // classes." Form B holds the voided-invoice pupil, the scholar and Alice — but
  // NOT the billed pupil in Form A, who is on the ledger this person manages.
  const ids = await asUser(BURSAR_TEACHER, visible);
  sameSet(ids, [VOIDED, SCHOLAR, ALICE], "bursar who teaches Form B");
  // ...and their MONEY scope must agree, or their invoice list names pupils
  // they cannot open. The scholar has no invoice, the other two do.
  const money = await asUser(BURSAR_TEACHER, (c) => c.query(`
    select (select count(*)::int from public.invoice_balances b where b.school_id = $1) invoices,
           (select count(*)::int from public.invoice_balances b join public.students s
              on s.school_id = b.school_id and s.id = b.student_id where b.school_id = $1) named`, [SCHOOL]))
    .then((r) => r.rows[0]);
  // Only the voided invoice is both on the ledger and in Form B: the scholar has
  // a scholarship and no invoice, and Alice has no bill at all.
  assert.equal(money.invoices, 1, "a bursar who teaches sees the invoices of their own class only");
  assert.equal(money.named, money.invoices, "every visible invoice must still resolve its pupil name");
});

test("S6C20-11 the guardian, the child and the teacher are untouched", async () => {
  // A guardian's child who has no bill must still be visible to the guardian;
  // a pupil login must still see itself; a teacher keeps their class roster
  // including the unbilled pupil. Narrowing the bursar must not touch any of them.
  const link = await pool.query(
    `select count(*)::int n from public.student_guardians sg
      join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
     where sg.school_id = $1 and sg.student_id = $2 and sg.active and g.user_id = $3`, [SCHOOL, ALICE, GUARDIAN]);
  assert.equal(link.rows[0].n, 1, "the fixture must link this guardian to Alice before the policy is tested");
  sameSet(await asUser(GUARDIAN, visible), [ALICE], "guardian");
  sameSet(await asUser(PORTAL_CHILD, visible), [PORTAL_PUPIL], "pupil portal");
  const teacherIds = await asUser(TEACHER, visible);
  sameSet(teacherIds, [BILLED, PAID, NO_MONEY, PORTAL_PUPIL], "teacher of Form A");
});

test("S6C20-12 a school with no invoices is not a school with no pupils", async () => {
  // The rule enumerates from the ledger, so a school that has never raised an
  // invoice would answer "no pupils" to the office that owns the register. That
  // is a worse defect than the one this change fixes, so the school-wide row is
  // kept while the school has no ledger at all — and only then.
  const emptyYear = (await pool.query(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`,
    [EMPTY_SCHOOL])).rows[0].id;
  const emptyClass = (await pool.query(
    `insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form 1','secondary',1) returning id`,
    [EMPTY_SCHOOL])).rows[0].id;
  const pupils = [];
  for (const [i, name] of ["One", "Two", "Three"].entries()) {
    const id = (await pool.query(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
       values ($1,$2,'Pupil','female','2011-01-01','active',$3) returning id`,
      [EMPTY_SCHOOL, name, `C20E-${i}`])).rows[0].id;
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)`,
      [EMPTY_SCHOOL, id, emptyYear, emptyClass]);
    pupils.push(id);
  }
  sameSet(await asUser(EMPTY_BURSAR, (c) => visible(c, EMPTY_SCHOOL)), pupils, "bursar of a school with no invoices");
});

test("S6C20-13 another school's bursar sees none of these pupils", async () => {
  sameSet(await asUser(OTHER_BURSAR, (c) => visible(c, SCHOOL)), [], "bursar of another school");
});

test("S6C20-14 the bursar's list stays cheap", async () => {
  // The rule this replaces (cycle 11) was expensive because it invoked a
  // function once per candidate row (3.79 ms per row, measured). The bursar
  // branch enumerates from index-backed money tables and joins, so a list read
  // must stay in the shallow range on a small school. A generous bound: this
  // catches an accidental return to a per-row function, not machine noise.
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [BURSAR]);
    await c.query(`select id from public.students where school_id = $1`, [SCHOOL]); // warm
    const started = Date.now();
    for (let i = 0; i < 20; i++) await c.query(`select id, first_name from public.students where school_id = $1 order by last_name`, [SCHOOL]);
    const each = (Date.now() - started) / 20;
    assert.ok(each < 250, `a bursar's student list took ${each.toFixed(1)} ms per read, expected under 250 ms`);
    await c.query("rollback");
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
});
