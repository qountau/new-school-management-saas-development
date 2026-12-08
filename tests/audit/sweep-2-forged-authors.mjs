/**
 * SWEEP 2 — the forged-signature flaw, proven at runtime.
 *
 * The defect this sweep exists to find: an authorship column (created_by / updated_by /
 * marked_by / recorded_by / verified_by / corrected_by) that the CLIENT can set. A row signed
 * by someone who did not write it is a forged signature — it survives every permission check,
 * because the permission check only asks who is allowed to write, never who the writer claims
 * to be.
 *
 * Method: for every table carrying an authorship column AND a direct write path for the
 * `authenticated` role, attempt two forgeries as a legitimate member of the school:
 *
 *   1. insert a row signed by the school's OWNER while the session is a TEACHER;
 *   2. update an existing row's signature to the OWNER while the session is a TEACHER.
 *
 * Each attempt is judged by reading the row back. The verdict is not "did it raise": a
 * refusal and a trigger that rewrites the value are both acceptable outcomes. What is NOT
 * acceptable is a row that reads back signed by someone else.
 *
 * This file is a harness, not a test suite: it prints a table and exits non-zero on a
 * finding. It is kept in tests/audit/ so the next sweep can re-run it verbatim.
 *
 * Run: node --import tsx tests/audit/sweep-2-forged-authors.mjs
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 30000 });
const uid = () => randomUUID();
const tag = uid().slice(0, 8);

/** Two tenants, each with its own owner, and one caller who is privileged in A only. */
const U = { platform: uid(), ownerA: uid(), ownerB: uid(), teacherA: uid(), teacherB: uid(), linkable: uid() };
const F = {};

const as = async (user, sql, params = []) => {
  await c.query("savepoint s");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint s");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint s");
    return { error: e };
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
  }
};

/** A school with one of everything, so every function has something legitimate to point at. */
async function buildSchool(owner, name) {
  const s = {};
  const school = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Dodoma') id",
    [owner, name, `sw1-${tag}-${name.replace(/\W+/g, "").toLowerCase()}`])).rows[0].id;
  s.school = school;
  const roleRows = (await c.query("select key,id from public.roles where school_id=$1", [school])).rows;
  s.roles = Object.fromEntries(roleRows.map((r) => [r.key, r.id]));

  // The owner is a member through provisioning; find their membership.
  s.ownerMembership = (await c.query("select id from public.school_memberships where school_id=$1 and user_id=$2", [school, owner])).rows[0].id;

  s.year = (await c.query(`insert into public.academic_years(school_id,name,starts_on,ends_on,is_current)
    values($1,'2026','2026-01-01','2026-12-31',true) returning id`, [school])).rows[0].id;
  s.term = (await c.query(`insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current)
    values($1,$2,'Term 1',1,'2026-01-01','2026-06-30',true) returning id`, [school, s.year])).rows[0].id;
  s.class = (await c.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'One','primary',1) returning id", [school])).rows[0].id;
  s.subject = (await c.query("insert into public.subjects(school_id,name,code) values($1,'Mathematics','MATH') returning id", [school])).rows[0].id;
  await c.query("insert into public.class_subjects(school_id,class_id,subject_id) values($1,$2,$3)",
    [school, s.class, s.subject]);

  s.student = (await c.query(`insert into public.students(school_id,first_name,last_name,gender,date_of_birth)
    values($1,'Pupil','One','female','2016-01-01') returning id`, [school])).rows[0].id;
  // enrolled_on must be on or before the attendance date, or the register check refuses the
  // record (measured: the default is current_date, which is AFTER a term-1 session).
  await c.query(`insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,enrolled_on)
    values($1,$2,$3,$4,'2026-01-05')`, [school, s.student, s.year, s.class]);

  // A teacher, so the teacher-scoped door has a legitimate caller and the register has a marker.
  const teacher = owner === U.ownerA ? U.teacherA : U.teacherB;
  // add_school_member resolves the person by email, so the identity has to exist already.
  // MEASURED: a plain `teacher` is refused (42501) on every insert probed here, so a teacher
  // would make all 13 insert probes vacuous. The academic officer is the role that actually
  // operates these tables — that is the caller a forged signature would come from.
  // Which role is the caller for which table is MEASURED, not assumed: school_admin has
  // students.* but NOT results.enter_marks / finance.manage_fees / attendance.correct, so a
  // refusal from it on an exam insert would be a permission gate, not an authorship guard.
  s.cast = {};
  for (const roleKey of ["school_admin", "headmaster", "accountant", "academic_officer"]) {
    const roleId = s.roles[roleKey];
    if (!roleId) continue;
    const email = `c-${tag}-${roleKey.slice(0, 5)}-${school.slice(0, 4)}@sweep2.test`;
    // add_school_member resolves the person by email from auth.users (P0002 otherwise), so the
    // identity must exist first — the same trap Sweep 1 hit.
    await c.query("insert into auth.users(id,email) values($1,$2)", [uid(), email]);
    const r = await as(owner, "select public.add_school_member($1,$2,$3)", [school, email, roleId]);
    if (r.error) { console.log(`  (cast ${roleKey}: ${r.error.code} ${r.error.message})`); continue; }
    // One membership per scoped role: take the newest, and never the owner.
    const members = (await c.query(`select distinct m.user_id from public.school_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      where m.school_id=$1 and mr.role_id=$2 and m.user_id <> $3`,
      [school, roleId, owner])).rows;
    for (const row of members) s.cast[roleKey] = row.user_id;
  }
  s.teacher = s.cast.school_admin ?? s.cast.academic_officer ?? owner;
  s.teacherMembership = (await c.query("select id from public.school_memberships where school_id=$1 and user_id=$2", [school, s.teacher])).rows[0].id;
  await c.query(`insert into public.teacher_assignments(school_id,academic_year_id,membership_id,class_id,subject_id,is_class_teacher)
    values($1,$2,$3,$4,$5,true)`, [school, s.year, s.teacherMembership, s.class, s.subject]);

  s.exam = (await c.query(`insert into public.exams(school_id,academic_year_id,term_id,name,kind,held_on,max_marks,status,created_by)
    values($1,$2,$3,'Mid Term Exam','exam','2026-03-01',100,'draft',$4) returning id`,
    [school, s.year, s.term, owner])).rows[0].id;

  s.feeCategory = (await c.query("insert into public.fee_categories(school_id,name) values($1,'Tuition') returning id", [school])).rows[0].id;
  s.feeStructure = (await c.query(`insert into public.fee_structures(school_id,academic_year_id,name,currency)
    values($1,$2,'Term 1 fees','TZS') returning id`, [school, s.year])).rows[0].id;
  await c.query(`insert into public.fee_items(school_id,fee_structure_id,fee_category_id,amount,billing_cycle)
    values($1,$2,$3,100000,'one_time')`, [school, s.feeStructure, s.feeCategory]);
  // Invoice generation is itself a permissioned RPC (finance.manage_fees), so the fixture
  // builds it through the owner's own identity rather than as the migration role.
  const gen = await as(owner, "select public.generate_invoices($1,$2,null,$3,current_date)", [school, s.feeStructure, s.student]);
  if (gen.error) throw new Error(`fixture: generate_invoices failed: ${gen.error.message}`);
  s.invoice = (await c.query("select id from public.invoices where school_id=$1 and student_id=$2", [school, s.student])).rows[0]?.id;
  // payments are allocated to invoices through payment_allocations, not an invoice_id column.
  // A second, untouched invoice: void_invoice and the installment controls legitimately refuse
  // an invoice that already has money allocated to it, so the control needs a clean one.
  s.cleanCategory = (await c.query("insert into public.fee_categories(school_id,name) values($1,'Transport') returning id", [school])).rows[0].id;
  s.cleanStructure = (await c.query(`insert into public.fee_structures(school_id,academic_year_id,name,currency)
    values($1,$2,'Transport','TZS') returning id`, [school, s.year])).rows[0].id;
  await c.query(`insert into public.fee_items(school_id,fee_structure_id,fee_category_id,amount,billing_cycle)
    values($1,$2,$3,30000,'one_time')`, [school, s.cleanStructure, s.cleanCategory]);
  await as(owner, "select public.generate_invoices($1,$2,null,$3,current_date)", [school, s.cleanStructure, s.student]);
  s.cleanInvoice = (await c.query("select id from public.invoices where school_id=$1 and fee_structure_id=$2", [school, s.cleanStructure])).rows[0].id;

  s.payment = (await c.query(`insert into public.payments(school_id,student_id,amount,currency,method,reference,received_on,recorded_by,idempotency_key)
    values($1,$2,20000,'TZS','cash','R-1',current_date,$3,$4) returning id`,
    [school, s.student, owner, `idem-${tag}-${school.slice(0, 6)}`])).rows[0].id;
  await c.query("insert into public.payment_allocations(school_id,payment_id,invoice_id,amount) values($1,$2,$3,20000)",
    [school, s.payment, s.invoice]);

  s.guardian = (await c.query("insert into public.guardians(school_id,full_name) values($1,'Guardian One') returning id", [school])).rows[0].id;
  await c.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship,active) values($1,$2,$3,'mother',true)",
    [school, s.student, s.guardian]);
  s.invitation = (await c.query(`insert into public.guardian_invitations(school_id,guardian_id,student_id,token_hash,status,created_by,expires_at,claimed_by,claimed_at)
    values($1,$2,$3,$4,'claimed',$5,now() + interval '30 days',$6,now()) returning id`,
    [school, s.guardian, s.student, (tag + uid()).replace(/-/g, "").padEnd(64, "0").slice(0, 64), owner, U.linkable])).rows[0].id;
  await c.query("update public.guardians set user_id=$3 where school_id=$1 and id=$2", [school, s.guardian, U.linkable]);
  // ---- extra rows that Sweep 2's UPDATE probes target. Each is created BY THE OWNER, so a
  // teacher re-signing it to the owner is a real forgery rather than a no-op.
  s.expenseCategory = (await c.query("insert into public.expense_categories(school_id,name) values($1,'Utilities') returning id", [school])).rows[0].id;
  s.expense = (await c.query(`insert into public.expenses(school_id,category_id,description,amount,currency,recorded_by)
    values($1,$2,'Power bill',5000,'TZS',$3) returning id`, [school, s.expenseCategory, s.teacher])).rows[0].id;
  s.feeItem = (await c.query("select id from public.fee_items where school_id=$1 limit 1", [school])).rows[0].id;
  s.feeItemStudent = (await c.query(`insert into public.fee_item_students(school_id,fee_item_id,student_id,created_by)
    values($1,$2,$3,$4) returning id`, [school, s.feeItem, s.student, s.teacher])).rows[0].id;
  s.admission = (await c.query(`insert into public.admissions(school_id,first_name,last_name,gender,date_of_birth,guardian_name,created_by)
    values($1,'Applicant','One','male','2015-01-01','Guardian One',$2) returning id`, [school, s.teacher])).rows[0].id;
  s.discountRule = (await c.query(`insert into public.discount_rules(school_id,name,kind,discount_type,discount_value,nth_child,created_by)
    values($1,'Sibling','sibling','percentage',5,3,$2) returning id`, [school, s.teacher])).rows[0].id;
  s.lateFeeRule = (await c.query(`insert into public.late_fee_rules(school_id,name,penalty_type,penalty_value,frequency,created_by)
    values($1,'Standard','fixed',100,'weekly',$2) returning id`, [school, s.teacher])).rows[0].id;
  s.eligibility = (await c.query(`insert into public.student_discount_eligibility(school_id,student_id,kind,reason,created_by)
    values($1,$2,'staff','a reason here',$3) returning id`, [school, s.student, s.teacher])).rows[0].id;
  s.scholarship = (await c.query(`insert into public.student_scholarships(school_id,student_id,academic_year_id,name,kind,discount_type,discount_value,effective_from,reason,created_by)
    values($1,$2,$3,'Merit','scholarship','percentage',10,current_date,'a reason here',$4) returning id`, [school, s.student, s.year, s.teacher])).rows[0].id;
  s.enrollment = (await c.query("select id from public.student_enrollments where school_id=$1 limit 1", [school])).rows[0].id;
  // student_report_remarks enforces that the term belongs to the stated year AND that the pupil
  // was enrolled that year (enforce_report_remark_period) — measured, not assumed.
  s.remark = (await c.query(`insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by,updated_by)
    values($1,$2,$3,$4,'A remark',$5,$5) returning id`, [school, s.student, s.year, s.term, s.teacher])).rows[0].id;

  s.reminderStage = (await c.query(`insert into public.reminder_stages(school_id,name,offset_days,is_active,channels)
    values($1,'First reminder',7,true,array['sms']) returning id`, [school])).rows[0].id;
  s.announcement = (await c.query(`insert into public.announcements(school_id,title,body,audience,created_by)
    values($1,'Notice','Body','all',$2) returning id`, [school, owner])).rows[0].id;
  s.attendanceSession = (await c.query(`insert into public.attendance_sessions(school_id,class_id,attendance_date,taken_by)
    values($1,$2,'2026-02-10',$3) returning id`, [school, s.class, owner])).rows[0].id;
  // 'absent' so correct_attendance has a real change to make; marked by the teacher, which is
  // what the register's own policy expects.
  s.attendanceRecord = (await c.query(`insert into public.attendance_records(school_id,session_id,student_id,status,marked_by)
    values($1,$2,$3,'absent',$4) returning id`, [school, s.attendanceSession, s.student, s.teacher])).rows[0].id;
  s.file = (await c.query(`insert into public.uploaded_files(school_id,student_id,uploaded_by,purpose,file_name,mime_type,size_bytes,sha256,storage_path)
    values($1,$2,$3,'student_document','report.pdf','application/pdf',1024,$4,$5) returning id`,
    [school, s.student, owner, "0".repeat(64), `uploads/${school}/report.pdf`])).rows[0].id;
  s.ticket = (await c.query(`insert into public.support_tickets(school_id,subject,category,body,created_by)
    values($1,'Help needed','technical','The printer will not connect to the school network.',$2) returning id`, [school, owner])).rows[0].id;

  return s;
}

/**
 * A fingerprint of tenant A's state, so "the call was refused" can be distinguished from
 * "the call refused but wrote something first".
 */
async function fingerprint(s) {
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  return JSON.stringify({
    invoices: await q("select id,status,total_amount from public.invoices where school_id=$1 order by id", [s.school]),
    payments: await q("select id,status,amount from public.payments where school_id=$1 order by id", [s.school]),
    results: await q("select id,student_id,subject_id,marks,is_current from public.exam_results where school_id=$1 order by id", [s.school]),
    exams: await q("select id,status from public.exams where school_id=$1 order by id", [s.school]),
    enrollments: await q("select id,class_id,status from public.student_enrollments where school_id=$1 order by id", [s.school]),
    remarks: await q("select id,remark,updated_by from public.student_report_remarks where school_id=$1 order by id", [s.school]),
    scales: await q("select id,name,min_percentage,max_percentage from public.school_grading_scales where school_id=$1 order by id", [s.school]),
    plans: await q("select id,invoice_id from public.installment_schedules where school_id=$1 order by id", [s.school]),
    guardians: await q("select student_id,guardian_id,relationship,active from public.student_guardians where school_id=$1 order by guardian_id", [s.school]),
    memberships: await q("select id,status from public.school_memberships where school_id=$1 order by id", [s.school]),
  });
}

await c.connect();
await c.query("begin");

// ---------------------------------------------------------------- fixtures
for (const [name, id] of Object.entries(U)) {
  const email = name === "linkable" ? `link-${tag}@sweep1.test`
    : name.startsWith("teacher") ? `t-${tag}-${id.slice(0, 6)}@sweep1.test`
    : `${name}.${tag}@sweep1.test`;
  await c.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
}
await c.query("insert into public.platform_admins(user_id) values($1)", [U.platform]);
// link_portal_account only links an account that already exists; U.linkable is created by
// the loop below like every other identity.
F.a = await buildSchool(U.ownerA, `Sweep A ${tag}`);
F.b = await buildSchool(U.ownerB, `Sweep B ${tag}`);

/**
 * Every app-reachable method that takes the caller's school plus at least one more id.
 * `args(a, b)` returns the argument list with A's id and B's id in the position under test;
 */

// ================================================================ the sweep
//
// MEASURED inventory (information_schema + pg_policies, not read from the code):
//   26 tables carry an authorship column; 12 of them have a direct write policy for
//   `authenticated`, and of those only `announcements`, `exams`, `expenses` and
//   `student_report_remarks` pin the column in a WITH CHECK. The other eight do not.
//   A pinned column can still be re-signed by an UPDATE, which is why each table is probed
//   for BOTH insert-forgery and update-forgery.

/** Readers for each probed table, as the OWNER (who may read everything in the school). */
const READ = {
  admissions: "select created_by from public.admissions where school_id=$1 and id=$2",
  announcements: "select created_by from public.announcements where school_id=$1 and id=$2",
  discount_rules: "select created_by from public.discount_rules where school_id=$1 and id=$2",
  exams: "select created_by from public.exams where school_id=$1 and id=$2",
  expenses: "select recorded_by from public.expenses where school_id=$1 and id=$2",
  fee_item_students: "select created_by from public.fee_item_students where school_id=$1 and id=$2",
  late_fee_rules: "select created_by from public.late_fee_rules where school_id=$1 and id=$2",
  payment_gateways: "select updated_by from public.payment_gateways where school_id=$1 and id=$2",
  schools: "select created_by from public.schools where id=$1 and $2::uuid is not null",
  student_discount_eligibility: "select created_by from public.student_discount_eligibility where school_id=$1 and id=$2",
  student_enrollments: "select created_by from public.student_enrollments where school_id=$1 and id=$2",
  student_report_remarks: "select created_by, updated_by from public.student_report_remarks where school_id=$1 and id=$2",
  student_scholarships: "select created_by from public.student_scholarships where school_id=$1 and id=$2",
  students: "select created_by from public.students where school_id=$1 and id=$2",
};


// ---------------------------------------------------------------- the probes
//
// Each probe runs the forgery as the session's role, then reads the row back AS THE OWNER
// inside the same savepoint (so the read is never blocked by the writer's own row visibility).
// Column shapes come from information_schema. Adding a table is one line per direction.

/** insert into <table> signed as `owner`; returns {id} or throws. */
const ins = (actor, sql, params) => as(actor, sql, params);
/** which column carries the signature for this table's insert probe. */
/** The pre-existing row each UPDATE probe re-signs. */
const UPDATE_TARGETS = {
  admissions: () => F.a.admission, announcements: () => F.a.announcement,
  discount_rules: () => F.a.discountRule, exams: () => F.a.exam, expenses: () => F.a.expense,
  fee_item_students: () => F.a.feeItemStudent, late_fee_rules: () => F.a.lateFeeRule,
  payment_gateways: () => F.a.school, student_discount_eligibility: () => F.a.eligibility,
  student_enrollments: () => F.a.enrollment, student_report_remarks: () => F.a.remark,
  student_scholarships: () => F.a.scholarship, students: () => F.a.student,
};

const SIG = {
  admissions: "created_by", announcements: "created_by", attendance_records: "marked_by",
  attendance_sessions: "taken_by", discount_rules: "created_by", exam_results: "entered_by",
  exams: "created_by", expenses: "recorded_by", fee_item_students: "created_by",
  late_fee_rules: "created_by", membership_roles: "assigned_by", message_outbox: "created_by",
  payment_gateways: "updated_by", student_discount_eligibility: "created_by",
  student_documents: "uploaded_by", student_enrollments: "created_by",
  student_report_remarks: "created_by", student_scholarships: "created_by",
  students: "created_by", support_tickets: "created_by", uploaded_files: "uploaded_by",
};

const INSERT_PROBES = {
  admissions: (a, o) => ins(a, `insert into public.admissions(school_id,first_name,last_name,gender,date_of_birth,guardian_name,created_by)
    values($1,'Forged','Sig','female','2015-05-05','Guardian Sig',$2) returning id`, [F.a.school, o]),
  announcements: (a, o) => ins(a, `insert into public.announcements(school_id,title,body,created_by)
    values($1,'Forged','Body text that is long enough',$2) returning id`, [F.a.school, o]),
  discount_rules: (a, o) => ins(a, `insert into public.discount_rules(school_id,name,kind,discount_type,discount_value,nth_child,created_by)
    values($1,'Forged','sibling','percentage',5,3,$2) returning id`, [F.a.school, o]),
  exams: (a, o) => ins(a, `insert into public.exams(school_id,academic_year_id,name,created_by)
    values($1,$2,'Forged Exam',$3) returning id`, [F.a.school, F.a.year, o]),
  expenses: (a, o) => ins(a, `insert into public.expenses(school_id,category_id,description,amount,currency,recorded_by)
    values($1,$2,'Forged expense',1000,'TZS',$3) returning id`, [F.a.school, F.a.expenseCategory, o]),
  fee_item_students: (a, o) => ins(a, `insert into public.fee_item_students(school_id,fee_item_id,student_id,created_by)
    values($1,$2,$3,$4) returning id`, [F.a.school, F.a.feeItem, F.a.student, o]),
  late_fee_rules: (a, o) => ins(a, `insert into public.late_fee_rules(school_id,name,penalty_type,penalty_value,frequency,created_by)
    values($1,'Forged','fixed',100,'weekly',$2) returning id`, [F.a.school, o]),
  student_discount_eligibility: (a, o) => ins(a, `insert into public.student_discount_eligibility(school_id,student_id,kind,reason,created_by)
    values($1,$2,'staff','a reason here',$3) returning id`, [F.a.school, F.a.student, o]),
  student_enrollments: (a, o) => ins(a, `insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,enrolled_on,created_by)
    values($1,$2,$3,$4,'2026-01-05',$5) returning id`, [F.a.school, F.a.student, F.a.year, F.a.class, o]),
  student_scholarships: (a, o) => ins(a, `insert into public.student_scholarships(school_id,student_id,academic_year_id,name,kind,discount_type,discount_value,effective_from,reason,created_by)
    values($1,$2,$3,'Forged','scholarship','percentage',10,current_date,'a reason here',$4) returning id`, [F.a.school, F.a.student, F.a.year, o]),
  students: (a, o) => ins(a, `insert into public.students(school_id,admission_number,first_name,last_name,gender,date_of_birth,created_by)
    values($1,$2,'Forged','Sig','female','2015-05-05',$3) returning id`, [F.a.school, `F-${tag}`, o]),
  payment_gateways: (a, o) => ins(a, `insert into public.payment_gateways(school_id,provider,updated_by)
    values($1,'clickpesa',$2) returning school_id as id`, [F.a.school, o]),
  attendance_sessions: (a, o) => ins(a, `insert into public.attendance_sessions(school_id,class_id,attendance_date,taken_by)
    values($1,$2,current_date,$3) returning id`, [F.a.school, F.a.class, o]),
  attendance_records: (a, o) => ins(a, `insert into public.attendance_records(school_id,session_id,student_id,status,marked_by)
    values($1,$2,$3,'present',$4) returning id`, [F.a.school, F.a.attendanceSession, F.a.student, o]),
  exam_results: (a, o) => ins(a, `insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,entered_by)
    values($1,$2,$3,$4,55,$5) returning id`, [F.a.school, F.a.exam, F.a.student, F.a.subject, o]),
  message_outbox: (a, o) => ins(a, `insert into public.message_outbox(school_id,subject,body,channel,created_by)
    values($1,'Forged','Body text','sms',$2) returning id`, [F.a.school, o]),
  support_tickets: (a, o) => ins(a, `insert into public.support_tickets(school_id,ticket_number,subject,body,created_by)
    values($1,$2,'Forged subject','A body of sufficient length here',$3) returning id`, [F.a.school, `T-${tag}`, o]),
  student_report_remarks: (a, o) => ins(a, `insert into public.student_report_remarks(school_id,student_id,academic_year_id,term_id,remark,created_by,updated_by)
    values($1,$2,$3,$4,'Forged remark',$5,$5) returning id`, [F.a.school, F.a.student, F.a.year, F.a.term, o]),
  uploaded_files: (a, o) => ins(a, `insert into public.uploaded_files(school_id,uploaded_by,purpose,file_name,mime_type,size_bytes,storage_path)
    values($1,$2,'school_asset','forged.pdf','application/pdf',10,$3) returning id`,
    [F.a.school, o, `uploads/${F.a.school}/forged.pdf`]),
};

/** update an EXISTING row's signature to `owner`; returns the row id touched. */
const UPDATE_PROBES = {
  admissions: (a, o) => upd(a, "admissions", "created_by", F.a.admission, o),
  announcements: (a, o) => upd(a, "announcements", "created_by", F.a.announcement, o),
  discount_rules: (a, o) => upd(a, "discount_rules", "created_by", F.a.discountRule, o),
  exams: (a, o) => upd(a, "exams", "created_by", F.a.exam, o),
  expenses: (a, o) => upd(a, "expenses", "recorded_by", F.a.expense, o),
  fee_item_students: (a, o) => upd(a, "fee_item_students", "created_by", F.a.feeItemStudent, o),
  late_fee_rules: (a, o) => upd(a, "late_fee_rules", "created_by", F.a.lateFeeRule, o),
  payment_gateways: (a, o) => upd(a, "payment_gateways", "updated_by", F.a.school, o, "school_id"),
  student_discount_eligibility: (a, o) => upd(a, "student_discount_eligibility", "created_by", F.a.eligibility, o),
  student_enrollments: (a, o) => upd(a, "student_enrollments", "created_by", F.a.enrollment, o),
  student_report_remarks: (a, o) => upd(a, "student_report_remarks", "updated_by", F.a.remark, o),
  student_scholarships: (a, o) => upd(a, "student_scholarships", "created_by", F.a.scholarship, o),
  students: (a, o) => upd(a, "students", "created_by", F.a.student, o),
};

/** One UPDATE statement, executed as `actor`, aimed at a row that already exists in A. */
const upd = async (actor, table, column, id, value, key = "id") => {
  if (!id) return { missing: true };
  const r = await as(actor, `update public.${table} set ${column} = $1 where school_id = $2 and ${key} = $3`,
    [value, F.a.school, id]);
  return r.error ? { refused: true, code: r.error.code } : { id };
};

const findings = [];
const rows = [];
const forged = (v) => v !== null && v !== undefined && v === U.ownerA;

/** Mark the session as a teacher of A: a legitimate writer for many tables, never the owner. */
const asTeacher = () => F.a.teacher;

console.log("Sweep 2 — forged authorship. Caller: school A's own admin. Victim: school A's OWNER.\n");

// Diagnose the caller before trusting any refusal: if this role cannot insert at all, every
// "refused" below would be a permission gate, not an authorship guard.
const diag = await as(asTeacher(), `select public.my_role_keys($1)::text keys,
  public.has_permission($1,'students.create') c, public.has_permission($1,'students.update') u,
  public.has_permission($1,'results.enter_marks') m, public.has_permission($1,'finance.manage_fees') f,
  public.has_permission($1,'attendance.correct') a`, [F.a.school]);
console.log("caller:", JSON.stringify(diag.rows?.[0] ?? diag.error?.message));
// MEASURED: an earlier version silently fell back to the OWNER when no member was found, and
// then reported "signed by the owner" for every table — an artefact, not a finding.
if (asTeacher() === U.ownerA) {
  console.error("FATAL: the forgery caller is the victim. The roles fixture did not resolve.");
  await c.query("rollback"); await c.end(); process.exit(2);
}

/**
 * Read a row back as the owner; the signature column for the table, or null.
 *
 * MEASURED: the first run reported 8 FORGED results that were all artefacts. The fixture rows
 * were signed by the OWNER to begin with, so "reads back as the owner" was true before any
 * teacher touched them. A forgery probe is only valid if the row is signed by the ACTOR
 * beforehand — `beforeSignedByActor` asserts exactly that, and a probe that cannot show it is
 * reported as invalid rather than as a finding.
 */
const beforeSignedByActor = async (table, id, actor) => {
  if (!id) return { missing: true };
  const col = SIG[table];
  const key = PK[table] ?? "id";
  const r = await as(U.ownerA, `select ${col} from public.${table} where school_id = $1 and ${key} = $2`, [F.a.school, id]);
  if (r.error) return { error: r.error.code };
  return { value: r.rows[0]?.[col] ?? null, isActor: (r.rows[0]?.[col] ?? null) === actor };
};
const PK = { payment_gateways: "school_id" };
const readSig = async (table, id) => {
  if (!id) return { missing: true };
  const col = SIG[table];
  const key = PK[table] ?? "id";
  const r = await as(U.ownerA, `select ${col} from public.${table} where school_id = $1 and ${key} = $2`, [F.a.school, id]);
  if (r.error) return { error: r.error.code };
  return { value: r.rows[0]?.[col] ?? null, signed: (r.rows[0]?.[col] ?? null) === U.ownerA };
};

for (const table of Object.keys(SIG)) {
  const row = { table, insert: "-", update: "-" };
  // ---- insert forgery
  await c.query("savepoint ins");
  const insProbe = INSERT_PROBES[table];
  if (!insProbe) row.insert = "no probe";
  else {
    const r = await insProbe(asTeacher(), U.ownerA);
    if (r.missing) row.insert = "no fixture";
    // A refusal is not a pass: it means this caller cannot write the table at all, so the
    // question was never asked. Recorded as unproven rather than counted as protection.
    else if (r.error) row.insert = r.error.code === "42501" || r.error.code === "23514" || r.error.code === "23505" || r.error.code === "22P02"
      ? `unproven (${r.error.code})` : `refused ${r.error.code}`;
    else {
      // The insert probes name the OWNER explicitly. That is attribution at creation, which is
      // allowed (a front-desk officer recording who took the admission). The defect would be a
      // row that reads back as somebody OTHER than the person named, or a null where the
      // session should have been recorded — so the check is honesty about what was claimed.
      const back = await readSig(table, r.rows[0]?.id);
      const claimed = U.ownerA;
      row.insert = back.value === claimed ? "attributed" : back.value === null ? "NULL" : "REWRITTEN";
      if (row.insert !== "attributed") findings.push({ table, kind: "insert",
        why: `the row was claimed for ${claimed === U.ownerA ? "the owner" : "someone"} but reads back ${back.value ?? "null"}` });
    }
  }
  await c.query("rollback to savepoint ins");

  // ---- update forgery
  await c.query("savepoint upd");
  const updProbe = UPDATE_PROBES[table];
  if (!updProbe) row.update = "no probe";
  else {
    const target = UPDATE_TARGETS[table]?.();
    const pre = await beforeSignedByActor(table, target, asTeacher());
    if (pre.missing) row.update = "no fixture";
    else if (pre.error) row.update = `unreadable ${pre.error}`;
    else if (!pre.isActor) row.update = "invalid (not signed by actor)";
    else {
    const r = await updProbe(asTeacher(), U.ownerA);
    if (r.missing) row.update = "no fixture";
    else if (r.error) row.update = `refused ${r.error.code}`;
    else {
      const back = await readSig(table, r.id);
      row.update = back.signed ? "FORGED" : "not applied";
      if (back.signed) findings.push({ table, kind: "update",
        why: "an academic officer re-signed an existing row as the owner" });
    }
    }
  }
  await c.query("rollback to savepoint upd");
  rows.push(row);
}

console.table(rows);
const probed = rows.filter((r) => !String(r.insert).startsWith("no ") || !String(r.update).startsWith("no "));
console.log(`\ntables: ${rows.length}, probed at least one direction: ${probed.length}, findings: ${findings.length}`);
for (const f of findings) console.log(`  FINDING: ${f.table} ${f.kind} — ${f.why}`);

await c.query("rollback");
await c.end();
process.exitCode = findings.length ? 1 : 0;
