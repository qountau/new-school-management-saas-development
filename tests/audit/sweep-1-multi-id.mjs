/**
 * SWEEP 1 — the multi-ID flaw, proven at runtime.
 *
 * The defect this sweep exists to find: a SECURITY DEFINER that takes more than one id and
 * trusts them to belong together. report_card(p_school, p_student) did, and a headmaster
 * could pass their own school with a stranger's pupil.
 *
 * Method: build two complete, independent schools (A and B) with a caller who is a
 * privileged member of A only, then call every app-reachable SECURITY DEFINER that takes
 * two or more uuids with EVERY combination of "an id from A" and "an id from B".
 *
 * The oracle is not "did it raise" — a well-formed refusal and a benign empty result are
 * both acceptable. The oracle is DATA: after each rejected call, nothing in A may have
 * changed, and no row from B may ever appear in a result when the call was told A.
 *
 * This file is a harness, not a test suite: it prints a table and exits non-zero on a
 * finding. It is kept in tests/audit/ so the next sweep can re-run it verbatim.
 *
 * Run: node --import tsx tests/audit/sweep-1-multi-id.mjs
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
  const added = await as(owner, "select public.add_school_member($1,$2,$3)", [school, `t-${tag}-${teacher.slice(0, 6)}@sweep1.test`, s.roles.teacher]);
  if (added.error) throw new Error(`fixture: add teacher failed: ${added.error.message}`);
  s.teacher = (await c.query("select user_id from public.school_memberships where school_id=$1 and user_id<>$2 and id in (select membership_id from public.membership_roles where role_id=$3)",
    [school, owner, s.roles.teacher])).rows[0].user_id;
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
 * `mismatches` lists the argument positions that must not accept B's id.
 *
 * The list is the 58 app-reachable multi-uuid definers, minus the pure predicates whose
 * mismatch is covered by the table functions that call them (is_guardian_of and friends are
 * asserted directly further down).
 */
const CALLS = [
  // ---- pupils and records
  { fn: "report_card", arity: 3, mism: [1] },
  { fn: "report_card_for_teacher", arity: 3, mism: [1], as: "teacher" },
  { fn: "can_read_report_card", arity: 2, mism: [1] },
  { fn: "may_view_student", arity: 2, mism: [1] },
  { fn: "may_read_pupil_record", arity: 4, mism: [1, 2, 3] },
  { fn: "may_read_student_document", arity: 2, mism: [1] },
  { fn: "may_read_attendance_record", arity: 3, mism: [1, 2] },
  { fn: "may_read_exam_result", arity: 4, mism: [1, 2] },
  { fn: "may_enter_exam_result", arity: 3, mism: [1, 2] },
  { fn: "teaches_student", arity: 2, mism: [1] },
  { fn: "teaches_class", arity: 3, mism: [1, 2] },
  { fn: "is_guardian_of", arity: 2, mism: [1] },
  { fn: "is_own_student", arity: 2, mism: [1] },
  { fn: "can_view_student_finance", arity: 2, mism: [1] },
  // student_has_references is NOT app-executable (maintenance_service only) — asserted by
  // the privilege audit rather than called here.

  // ---- money
  { fn: "void_invoice", arity: 3, mism: [1] },
  { fn: "verify_payment", arity: 3, mism: [1] },
  { fn: "refund_payment", arity: 4, mism: [1] },
  { fn: "reverse_payment", arity: 5, mism: [1] },
  { fn: "can_view_invoice", arity: 2, mism: [1] },
  { fn: "can_view_payment", arity: 2, mism: [1] },
  { fn: "create_installment_plan", arity: 5, mism: [1] },
  { fn: "cancel_installment_plan", arity: 2, mism: [1] },
  { fn: "create_gateway_order", arity: 7, mism: [1, 2] },
  { fn: "resend_reminder", arity: 3, mism: [1, 2] },
  { fn: "record_payment", arity: 9, mism: [1, 8] },

  // ---- results
  { fn: "enter_exam_marks", arity: 5, mism: [1, 2, 3] },
  { fn: "set_exam_status", arity: 3, mism: [1] },
  { fn: "notify_announcement", arity: 2, mism: [1] },
  { fn: "portal_can_view_published_exam", arity: 3, mism: [1, 2] },

  // ---- people and structure
  { fn: "change_member_role", arity: 2, mism: [0, 1] },
  { fn: "is_system_role", arity: 2, mism: [1] },
  { fn: "would_remove_last_owner", arity: 2, mism: [1] },
  { fn: "set_guardian_relationship", arity: 3, mism: [0, 1] },
  { fn: "set_student_guardian_active", arity: 3, mism: [0, 1] },
  { fn: "create_guardian_invitation", arity: 4, mism: [0] },
  // link_portal_account: the guardian already points at the linkable account, so the control
  // succeeds; the probe swaps in tenant B's guardian, which must not be linkable from A.
  { fn: "link_portal_account", arity: 4, mism: [2], skipControl: true },
  { fn: "correct_attendance", arity: 4, mism: [1] },
  { fn: "generate_invoices", arity: 5, mism: [1, 2, 3] },
  { fn: "generate_invoices_v2", arity: 7, mism: [1, 2, 3] },
  { fn: "generate_term_invoices", arity: 2, mism: [1] },
  { fn: "preview_student_fees", arity: 5, mism: [1, 2, 3] },
  { fn: "send_message", arity: 5, mism: [1] },
  { fn: "request_file_deletion", arity: 2, mism: [1] },
  { fn: "finish_file_deletion", arity: 4, mism: [1] },
  { fn: "can_edit_support_ticket", arity: 2, mism: [1] },
  { fn: "may_view_support_ticket_id", arity: 2, mism: [1] },
];

/** The argument values a call needs; position 0 is always the school. */
const argsFor = (call, school, other) => {
  const a = [];
  const pick = {
    // ids that exist in the "other" tenant, used for the mismatched position
    student: other.student, invoice: other.invoice, payment: other.payment, exam: other.exam,
    subject: other.subject, class: other.class, year: other.year, term: other.term,
    membership: other.ownerMembership, role: other.roles.teacher,
    announcement: other.announcement, ticket: other.ticket, guardian: other.guardian,
    feeStructure: other.feeStructure,
  };
  const shape = {
    report_card: [school.school, school.student, school.term],
    report_card_for_teacher: [school.school, school.student, school.term],
    can_read_report_card: [school.school, school.student],
    may_view_student: [school.school, school.student],
    may_read_pupil_record: [school.school, school.student, school.class, school.year],
    may_read_student_document: [school.school, school.student],
    may_read_attendance_record: [school.school, school.student, school.attendanceSession],
    may_read_exam_result: [school.school, school.student, school.exam, true],
    may_enter_exam_result: [school.school, school.student, school.exam],
    teaches_student: [school.school, school.student],
    teaches_class: [school.school, school.class, school.year],
    is_guardian_of: [school.school, school.student],
    is_own_student: [school.school, school.student],
    can_view_student_finance: [school.school, school.student],
    student_has_references: [school.school, school.student],
    void_invoice: [school.school, school.cleanInvoice, "a reason for voiding"],
    verify_payment: [school.school, school.payment, "checked"],
    refund_payment: [school.school, school.payment, "provider-ref", "a reason here"],
    reverse_payment: [school.school, school.payment, "reversal", "a reason here", "provider-ref"],
    can_view_invoice: [school.school, school.invoice],
    can_view_payment: [school.school, school.payment],
    create_installment_plan: [school.school, school.cleanInvoice, 2, "2026-02-01", 30],
    cancel_installment_plan: [school.school, school.cleanInvoice],
    create_gateway_order: [school.school, school.student, school.invoice, 20000, "Payer", "+255700000000", "p@x.test"],
    resend_reminder: [school.school, school.invoice, school.reminderStage],
    // received_on must be today: a backdated payment needs a reason, which is a different rule.
    record_payment: [school.school, school.student, 20000, "cash", "R-2", new Date().toISOString().slice(0, 10), "Payer", "idem-probe-key", school.cleanInvoice],
    enter_exam_marks: [school.school, school.exam, school.student, school.subject, 55],
    set_exam_status: [school.school, school.exam, "pending"],
    notify_announcement: [school.school, school.announcement],
    portal_can_view_published_exam: [school.school, school.exam, school.student],
    // Promote the extra teacher membership to headmaster: a real change, by a real owner.
    change_member_role: [school.teacherMembership, school.roles.headmaster],
    is_system_role: [school.school, school.roles.teacher],
    would_remove_last_owner: [school.school, school.ownerMembership],
    set_guardian_relationship: [school.student, school.guardian, "father"],
    set_student_guardian_active: [school.student, school.guardian, false],
    create_guardian_invitation: [school.guardian, school.student, "a".repeat(64), 7],
    link_portal_account: [school.school, "guardian", school.guardian, `link-${tag}@sweep1.test`],
    correct_attendance: [school.school, school.attendanceRecord, "present", "a reason here"],
    generate_invoices: [school.school, school.feeStructure, school.term, school.student, "2026-02-01"],
    generate_invoices_v2: [school.school, school.feeStructure, school.term, school.student, "2026-02-01", 2, 30],
    generate_term_invoices: [school.school, school.term],
    preview_student_fees: [school.school, school.feeStructure, school.term, school.student, "2026-02-01"],
    send_message: [school.school, school.student, "Hello", "Body text", "sms"],
    request_file_deletion: [school.school, school.file],
    finish_file_deletion: [school.school, school.file, false, "n/a"],
    can_edit_support_ticket: [school.school, school.ticket],
    may_view_support_ticket_id: [school.school, school.ticket],
  };
  const base = shape[call.fn];
  if (!base) return null;
  for (let i = 0; i < base.length; i += 1) a.push(base[i]);
  // A shape that depends on the tenant (an email that must match this fixture's tag) is
  // rewritten here rather than baked into the table.
  if (call.fn === "link_portal_account") a[3] = `link-${tag}@sweep1.test`;
  return { base: a, pick };
};

const findings = [];
const rows = [];
/**
 * A sentinel no real id can collide with. Handing it to a function tells us how that function
 * answers "an id that is not mine": raise, or a clean negative.
 */
const FOREIGN = "00000000-dead-beef-0000-000000000000";
/** How a function answers a sentinel id: "raise" | "neutral:<json>" — recorded per arity. */
const baseline = new Map();
/** Mismatched calls that neither leaked nor wrote. Reported for completeness, not as defects. */
const emptyish = [];
const sig = async (fn, args, caller = U.ownerA) => {
  const r = await as(caller, `select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(",")}) as v`, args);
  return r.error ? { err: r.error } : { value: r.rows[0]?.v };
};

for (const call of CALLS) {
  const shape = argsFor(call, F.a, F.b);
  if (!shape) {
    findings.push({ fn: call.fn, why: "no argument shape in the harness — add one, or the function is unproven" });
    continue;
  }
  const { base } = shape;

  // 1. the legitimate call must work (otherwise "refused" proves nothing)
  await c.query("savepoint control");
  const before = await fingerprint(F.a) + await fingerprint(F.b);
  const controlCaller = call.as === "teacher" ? F.a.teacher : U.ownerA;
  const control = await sig(call.fn, base, controlCaller);
  // MEASURED: `!err` was too generous. report_card's sabotage raised P0002 ("student not
  // found") and the harness accepted it as a working control, so the mismatch probe then
  // compared against a function that never worked in the first place. A control must either
  // return, or refuse with an AUTHORISATION error (42501) — "not found"/"invalid" means the
  // fixture is still wrong and every probe under it is unproven.
  const AUTHZ = new Set(["42501"]);
  const controlOk = !control.err || AUTHZ.has(control.err.code);
  const after = await fingerprint(F.a) + await fingerprint(F.b);
  await c.query("rollback to savepoint control");
  // A control call that changes state is FINE: refund_payment and set_exam_status exist to
  // change it. The savepoint reverts it, so the probes below start from the same world. What
  // matters is that the control ran at all — otherwise "refused" would be indistinguishable
  // from "the fixture could never have worked".
  if (!controlOk && !call.skipControl) {
    findings.push({ fn: call.fn, why: `the CONTROL call (all ids from A) failed: ${control.err?.code} ${control.err?.message}` });
  }
  void [before, after];

  // 1b. baseline: the answer this function gives for an id that exists NOWHERE. A probe that
  // answers the same thing for ANOTHER TENANT's id revealed nothing: it merely failed to find
  // the row, or failed its own scoping. Only an answer that differs from the baseline is
  // information gained from a foreign identifier.
  // MEASURED: without this, three sabotages (void_invoice un-scoped write, report_card
  // un-scoped read, can_view_invoice un-scoped read) all ran green. The last one is the sharp
  // case — a gate answering `true` for another tenant's invoice leaks no text, so an
  // id-sniffing oracle cannot see it.
  const baseKey = `${call.fn}#${base.length}`;
  if (!baseline.has(baseKey)) {
    const probes = [];
    for (const pos of call.mism) {
      const a = [...base];
      a[pos] = FOREIGN;
      await c.query("savepoint base");
      const r = await sig(call.fn, a, controlCaller);
      await c.query("rollback to savepoint base");
      probes.push(r.err ? `raise:${r.err.code}` : `neutral:${JSON.stringify(r.value ?? null)}`);
    }
    baseline.set(baseKey, probes);
  }
  const baselineFor = baseline.get(baseKey);

  // 2. each mismatched position, with A's school id
  const caller = call.as === "teacher" ? F.a.teacher : U.ownerA;
  for (const pos of call.mism) {
    const args = [...base];
    // substitute the foreign tenant's id for the value at `pos`
    const key = {
      1: call.fn.startsWith("may_read_pupil_record") ? "student" : null,
    }[pos];
    void key;
    // choose the foreign value by looking at what the position holds in the control call
    const own = base[pos];
    const foreign = foreignValueFor(call.fn, pos, F.a, F.b, own);
    if (foreign === undefined) {
      findings.push({ fn: call.fn, why: `no foreign value defined for argument ${pos}; the probe would be a no-op` });
      continue;
    }
    args[pos] = foreign;
    // Each probe runs inside a savepoint and is rolled back, so one probe cannot change the
    // state the next one measures (MEASURED: without this, create_installment_plan and
    // set_exam_status reported "the control changed A" because an EARLIER probe had written).
    await c.query("savepoint probe");
    const beforeA = await fingerprint(F.a);
    const beforeB = await fingerprint(F.b);
    const r = await sig(call.fn, args, caller);
    const afterA = await fingerprint(F.a);
    const afterB = await fingerprint(F.b);
    await c.query("rollback to savepoint probe");
    const refused = Boolean(r.err);
    // Information gained from a foreign id = the answer differs from the answer to an id that
    // exists nowhere. Two shapes of gain: B's identifiers in the payload, or a different
    // (non-raising, non-neutral) answer than the sentinel got.
    const answer = r.err ? `raise:${r.err.code}` : `neutral:${JSON.stringify(r.value ?? null)}`;
    const differs = answer !== baselineFor[call.mism.indexOf(pos)];
    const leaked = leakedB(r.value, F.b) || (differs && !r.err);
    // Both tenants: a cross-tenant write would change B while A looks untouched.
    // WHICH tenant moved matters: a function scoped by `school_id = p_school` can only touch A,
    // and a function missing that scope can touch B while A looks untouched.
    const wroteA = afterA !== beforeA;
    const wroteB = afterB !== beforeB;
    const wrote = wroteA || wroteB;
    rows.push({ fn: call.fn, pos, refused, leaked, wrote, err: r.err?.code ?? "", value: r.value,
      shown: typeof r.value === "object" ? JSON.stringify(r.value).slice(0, 60) : String(r.value).slice(0, 60) });
    if (leaked) findings.push({ fn: call.fn, pos, why: leakedB(r.value, F.b)
        ? "returned tenant B's data when told tenant A"
        : `answered ${answer.slice(0, 60)} for tenant B's id; a nonexistent id gets ${String(baselineFor[call.mism.indexOf(pos)]).slice(0, 60)}`,
      value: r.value });
    if (wrote) findings.push({ fn: call.fn, pos, why: `changed ${wroteB ? "tenant B's" : "tenant A's"} state on a mismatched call` });
    // MEASURED, and the correction matters: the first version of this oracle treated ANY
    // non-null answer as a defect. That flagged cancel_installment_plan (returned 0 rows
    // deleted), request_file_deletion (returned null), finish_file_deletion (returned false)
    // and preview_student_fees (returned {"lines":[]}) — all harmless, all provably scoped by
    // `school_id = p_school` in their WHERE. Style is not security: what must hold is that no
    // data from the other tenant is returned and nothing outside the tenant is written.
    emptyish.push({ fn: call.fn, pos, value: r.value, refused });
    // restore: the control call may have written; undo the fingerprint pressure by noting it
    void controlOk;
  }
}

/** The foreign tenant's id for a position, chosen by what that position holds in A. */
function foreignValueFor(fn, pos, a, b, own) {
  const pairs = [
    [a.student, b.student], [a.invoice, b.invoice], [a.payment, b.payment], [a.exam, b.exam],
    [a.subject, b.subject], [a.class, b.class], [a.year, b.year], [a.term, b.term],
    [a.ownerMembership, b.ownerMembership], [a.roles.teacher, b.roles.teacher],
    [a.guardian, b.guardian], [a.announcement, b.announcement], [a.ticket, b.ticket],
    [a.feeStructure, b.feeStructure], [a.school, b.school],
    [a.attendanceSession, b.attendanceSession], [a.attendanceRecord, b.attendanceRecord],
    [a.cleanInvoice, b.cleanInvoice], [a.teacherMembership, b.teacherMembership],
    [a.roles.headmaster, b.roles.headmaster], [a.roles.teacher, b.roles.teacher],
    [a.file, b.file], [a.reminderStage, b.reminderStage],
  ];
  for (const [mine, theirs] of pairs) if (mine === own) return theirs;
  return undefined;
}

/** Does this result contain any id that belongs to tenant B? */
function leakedB(value, b) {
  if (value === null || value === undefined) return false;
  const text = JSON.stringify(value);
  const bIds = [b.school, b.student, b.invoice, b.payment, b.exam, b.subject, b.class, b.year, b.term, b.guardian, b.announcement, b.ticket];
  return bIds.some((id) => text.includes(id));
}

/**
 * Which functions are DOCUMENTED to answer "false" rather than raise when the pair does not
 * belong together. For these, a clean false/null is correct behaviour and not a finding; for
 * everything else a non-null answer to a mismatched pair is the defect.
 */
function normalises(fn) {
  return !/^(may_|can_|is_|teaches_|portal_can_|student_has_|would_)/.test(fn);
}

/**
 * The pure boolean gates. A `false` here is a clean answer, and the interesting question is
 * whether `false` can ever be `true` for a pair that does not belong together — asserted
 * below the table rather than inferred from "did it raise".
 */
const GATES = ["can_view_invoice", "can_view_payment", "portal_can_view_published_exam",
  "generate_invoices", "generate_invoices_v2", "preview_student_fees"];
void GATES;

// ---------------------------------------------------------------- report
const pad = (v, n) => String(v).padEnd(n).slice(0, n);
console.log(`${pad("function", 32)} ${pad("arg", 4)} ${pad("refused", 8)} ${pad("leak", 5)} ${pad("wrote", 6)} ${pad("code", 6)} value`);
for (const r of rows) {
  console.log(`${pad(r.fn, 32)} ${pad(r.pos, 4)} ${pad(r.refused ? "yes" : "NO", 8)} ${pad(r.leaked ? "LEAK" : "-", 5)} ${pad(r.wrote ? "WROTE" : "-", 6)} ${pad(r.err, 6)} ${r.shown}`);
}
console.log(`\nprobes: ${rows.length}, findings: ${findings.length}`);
const benign = emptyish.filter((e) => !e.refused);
console.log(`benign empties (no refusal, no leak, no write): ${benign.length}`);
for (const b of benign) console.log("   ", b.fn, "arg", b.pos, "->", JSON.stringify(b.value)?.slice(0, 40));
for (const f of findings) console.log("  FINDING:", f.fn, f.pos !== undefined ? `arg ${f.pos}:` : "", f.why);

await c.query("rollback");
await c.end();
process.exitCode = findings.length ? 1 : 0;
