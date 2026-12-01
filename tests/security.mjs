/**
 * End-to-end multi-tenant security & integrity test.
 *
 * It drives the REAL running application over HTTP (including the server
 * actions, through the progressive-enhancement form posts) and inspects the
 * database. It creates School A, School B and several users.
 *
 *   !!  NEVER run this against a production database.  !!
 *   It refuses to run unless the database name contains "test".
 *
 * Usage (see docs/06-testing.md):
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app_test \
 *   TEST_BASE_URL=http://localhost:3999 node tests/security.mjs
 */
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3999";
const DB = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/app_test";
if (!new URL(DB).pathname.includes("test")) {
  console.error("Refusing to run: the database name must contain 'test'.");
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: DB });
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

let passed = 0, failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
}

const decode = (s) => s.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&#x27;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">");

async function req(path, { cookie, method = "GET", body } = {}) {
  const res = await fetch(BASE + path, { method, body, redirect: "manual", headers: cookie ? { cookie } : {} });
  const text = await res.text();
  return { status: res.status, location: res.headers.get("location") ?? "", text, setCookie: res.headers.getSetCookie?.() ?? [] };
}

/** Finds the form that has server-action hidden fields (and contains `mustContain`), then posts it. */
async function submit(path, cookie, fields, mustContain) {
  const page = await req(path, { cookie });
  const forms = [...page.text.matchAll(/<form\b[\s\S]*?<\/form>/g)].map((m) => m[0]).filter((f) => f.includes("$ACTION_REF"));
  const form = forms.find((f) => !mustContain || f.includes(`name="${mustContain}"`));
  if (!form) throw new Error(`No action form on ${path} (status ${page.status})`);
  const fd = new FormData();
  for (const m of form.matchAll(/<input type="hidden" name="(\$ACTION[^"]*)"(?: value="([^"]*)")?/g)) fd.append(m[1], decode(m[2] ?? ""));
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await req(path, { cookie, method: "POST", body: fd });
  return { ...res, hidden: [...fd.entries()].filter(([k]) => k.startsWith("$ACTION")) };
}

/** Next streams pages behind loading.tsx, so a page-level notFound()/redirect() arrives with HTTP 200 plus a marker. */
const isRedirectTo = (r, path) => r.location.includes(path) || r.text.includes(`url=${path}`);
const isDenied = (r, secret) => (r.status !== 200 || /Page not found/.test(r.text) || /NEXT_REDIRECT|http-equiv="refresh"/.test(r.text)) && (!secret || !r.text.includes(secret));

const sha = (s) => createHash("sha256").update(s).digest("hex");
const run = Date.now().toString(36);
const PASS = "TestPassw0rd!";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Dar_es_Salaam" }).format(new Date());

async function register(tag) {
  const email = `owner-${tag}-${run}@test.local`;
  const res = await submit("/register", "", {
    fullName: `Owner ${tag}`, email, phone: "0712345678", password: PASS, confirm: PASS, consent: "on",
    schoolName: `School ${tag} ${run}`, type: "combined", region: "Dodoma", district: "Dodoma Urban",
  }, "schoolName");
  const sid = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("sid="));
  return { email, cookie: sid ?? "", res };
}

async function fixtureUser(schoolId, roleKey, tag) {
  const [u] = await q("insert into profiles (email, password_hash, full_name) values ($1,'x',$2) returning id", [`${tag}-${run}@test.local`, `${tag} user`]);
  const [m] = await q("insert into school_memberships (school_id, user_id) values ($1,$2) returning id", [schoolId, u.id]);
  const [r] = await q("select id from roles where school_id=$1 and key=$2", [schoolId, roleKey]);
  await q("insert into membership_roles (membership_id, role_id, school_id) values ($1,$2,$3)", [m.id, r.id, schoolId]);
  const token = randomBytes(24).toString("base64url");
  await q("insert into sessions (user_id, token_hash, expires_at) values ($1,$2, now() + interval '1 day')", [u.id, sha(token)]);
  return { userId: u.id, membershipId: m.id, cookie: `sid=${token}` };
}

async function seedSchool(schoolId, label) {
  const [y] = await q("insert into academic_years (school_id,name,start_date,end_date,is_current) values ($1,$2,'2026-01-01','2026-12-31',true) returning id", [schoolId, `Y-${label}`]);
  const [c] = await q("insert into classes (school_id,name,level) values ($1,$2,'secondary') returning id", [schoolId, `Form I ${label}`]);
  const [s] = await q("insert into subjects (school_id,name) values ($1,$2) returning id", [schoolId, `Maths ${label}`]);
  await q("insert into class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)", [schoolId, c.id, s.id]);
  return { yearId: y.id, classId: c.id, subjectId: s.id };
}

async function addStudent(schoolId, seed, first, adm) {
  const [st] = await q("insert into students (school_id,admission_no,first_name,last_name,gender,admission_date) values ($1,$2,$3,'Tester','female','2026-01-10') returning id", [schoolId, adm, first]);
  await q("insert into student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on) values ($1,$2,$3,$4,'2026-01-10')", [schoolId, st.id, seed.yearId, seed.classId]);
  return st.id;
}

async function expectDbError(name, sql, params) {
  try { await q(sql, params); check(name, false, "(statement succeeded)"); } catch (e) { check(name, /violates|check constraint|foreign key|unique/i.test(e.message), e.message); }
}

try {
  console.log("\n== 1. Atomic school onboarding (real registration flow)");
  const before = Number((await q("select count(*) n from schools"))[0].n);
  const A = await register("A");
  const B = await register("B");
  check("School A and B sessions were issued", A.cookie.startsWith("sid=") && B.cookie.startsWith("sid="));
  const [schA] = await q("select * from schools where name=$1", [`School A ${run}`]);
  const [schB] = await q("select * from schools where name=$1", [`School B ${run}`]);
  check("Two schools were created", Number((await q("select count(*) n from schools"))[0].n) === before + 2 && schA && schB);
  const counts = async (id) => ({
    roles: Number((await q("select count(*) n from roles where school_id=$1", [id]))[0].n),
    rp: Number((await q("select count(*) n from role_permissions where school_id=$1", [id]))[0].n),
    memberships: Number((await q("select count(*) n from school_memberships where school_id=$1", [id]))[0].n),
    ownerRoles: Number((await q("select count(*) n from membership_roles mr join roles r on r.id=mr.role_id where mr.school_id=$1 and r.key='owner'", [id]))[0].n),
    settings: Number((await q("select count(*) n from school_settings where school_id=$1", [id]))[0].n),
    campuses: Number((await q("select count(*) n from campuses where school_id=$1 and is_main", [id]))[0].n),
    subs: Number((await q("select count(*) n from school_subscriptions where school_id=$1", [id]))[0].n),
    audit: Number((await q("select count(*) n from audit_logs where school_id=$1 and action='school.onboarded'", [id]))[0].n),
    scales: Number((await q("select count(*) n from grading_scales where school_id=$1", [id]))[0].n),
  });
  const ca = await counts(schA.id);
  check("9 role templates created", ca.roles === 9, JSON.stringify(ca));
  check("Role permissions assigned", ca.rp > 40);
  check("Exactly one owner membership with owner role", ca.memberships === 1 && ca.ownerRoles === 1);
  check("Settings, main campus, subscription, grading scales, audit event exist", ca.settings === 1 && ca.campuses === 1 && ca.subs === 1 && ca.scales === 2 && ca.audit === 1);
  const [adm] = await q("select count(*) n from platform_admins pa join profiles p on p.id=pa.user_id where p.email=$1", [A.email]);
  check("School owner is NOT a platform administrator", Number(adm.n) === 0);

  const dupSchools = Number((await q("select count(*) n from schools"))[0].n);
  await submit("/register", "", { fullName: "Dup", email: A.email, phone: "", password: PASS, confirm: PASS, consent: "on", schoolName: `Dup School ${run}`, type: "primary" }, "schoolName");
  check("Duplicate-email registration creates no school (rolled back)", Number((await q("select count(*) n from schools"))[0].n) === dupSchools && (await q("select 1 from schools where name=$1", [`Dup School ${run}`])).length === 0);
  await submit("/register", "", { fullName: "NoConsent", email: `nc-${run}@test.local`, phone: "", password: PASS, confirm: PASS, schoolName: `NoConsent ${run}`, type: "primary" }, "schoolName");
  check("Registration without consent creates nothing", (await q("select 1 from profiles where email=$1", [`nc-${run}@test.local`])).length === 0);

  console.log("\n== 2. Fixtures: students, staff, parent, suspended school");
  const seedA = await seedSchool(schA.id, "A");
  const seedB = await seedSchool(schB.id, "B");
  const a1 = await addStudent(schA.id, seedA, "Amina", `A-${run}-1`);
  const a2 = await addStudent(schA.id, seedA, "Asha", `A-${run}-2`);
  const b1 = await addStudent(schB.id, seedB, "Bakari", `B-${run}-1`);
  const teacherA = await fixtureUser(schA.id, "teacher", "teacherA");
  const parentA = await fixtureUser(schA.id, "parent", "parentA");
  const [g] = await q("insert into guardians (school_id, full_name, user_id) values ($1,'Parent A',$2) returning id", [schA.id, parentA.userId]);
  await q("insert into student_guardians (school_id,student_id,guardian_id,relationship,is_primary) values ($1,$2,$3,'Mother',true)", [schA.id, a1, g.id]);
  const [docA] = await q("insert into student_documents (school_id,student_id,name,kind,mime,size,data,uploaded_by) values ($1,$2,'a.pdf','other','application/pdf',4,'%PDF',$3) returning id", [schA.id, a1, teacherA.userId]);
  const [docB] = await q("insert into student_documents (school_id,student_id,name,kind,mime,size,data,uploaded_by) values ($1,$2,'b.pdf','other','application/pdf',4,'%PDF',$3) returning id", [schB.id, b1, teacherA.userId]);
  // outsider: has an account but no membership
  const [out] = await q("insert into profiles (email,password_hash,full_name) values ($1,'x','Outsider') returning id", [`outsider-${run}@test.local`]);
  const outTok = randomBytes(24).toString("base64url");
  await q("insert into sessions (user_id,token_hash,expires_at) values ($1,$2, now() + interval '1 day')", [out.id, sha(outTok)]);
  const outsider = `sid=${outTok}`;

  console.log("\n== 3. Tenant isolation over HTTP");
  const own = (r) => r.status === 200;
  check("Owner A can open own student", own(await req(`/students/${a1}`, { cookie: A.cookie })));
  check("Owner A CANNOT open School B student", isDenied(await req(`/students/${b1}`, { cookie: A.cookie }), "Bakari"));
  check("Owner B CANNOT open School A student", isDenied(await req(`/students/${a1}`, { cookie: B.cookie }), "Amina"));
  check("Owner A can download own document", (await req(`/api/documents/${docA.id}`, { cookie: A.cookie })).status === 200);
  check("Owner A CANNOT download School B document", (await req(`/api/documents/${docB.id}`, { cookie: A.cookie })).status === 404);
  check("Unauthenticated user cannot download a document", (await req(`/api/documents/${docA.id}`)).status === 404);
  const forged = `${A.cookie}; school=${schB.id}`;
  check("Forged 'school' cookie cannot switch tenant", isDenied(await req(`/students/${b1}`, { cookie: forged }), "Bakari"));
  const list = await req("/students", { cookie: A.cookie });
  check("Student list shows only own school's students", list.text.includes("Amina") && !list.text.includes("Bakari"));
  const exp = await req("/api/export/students", { cookie: A.cookie });
  check("CSV export contains only own school's students", exp.status === 200 && exp.text.includes("Amina") && !exp.text.includes("Bakari"));

  console.log("\n== 4. No membership / unauthenticated / platform boundary");
  check("User without membership is sent to onboarding", (await req("/dashboard", { cookie: outsider })).location.includes("/onboarding"));
  check("User without membership cannot read a student", isDenied(await req(`/students/${a1}`, { cookie: outsider }), "Amina"));
  check("Unauthenticated user is sent to login", (await req("/dashboard")).location.includes("/login"));
  const plat = await req("/platform", { cookie: A.cookie });
  check("School owner cannot open the platform area", plat.status !== 200 && !plat.location.endsWith("/platform"));

  console.log("\n== 5. Role & permission enforcement");
  check("Teacher is blocked from finance pages", isRedirectTo(await req("/finance", { cookie: teacherA.cookie }), "/forbidden"));
  check("Teacher is blocked from user management", isRedirectTo(await req("/settings/users", { cookie: teacherA.cookie }), "/forbidden"));
  check("Teacher cannot export reports", (await req("/api/export/payments", { cookie: teacherA.cookie })).status === 403);
  check("Parent can open own child", (await req(`/students/${a1}`, { cookie: parentA.cookie })).status === 200);
  check("Parent CANNOT open an unrelated student in the same school", isDenied(await req(`/students/${a2}`, { cookie: parentA.cookie }), "Asha"));
  const pl = await req("/students", { cookie: parentA.cookie });
  check("Parent's student list contains only the linked child", pl.text.includes("Amina") && !pl.text.includes("Asha"));
  check("Parent is blocked from finance admin pages", isRedirectTo(await req("/finance/payments", { cookie: parentA.cookie }), "/forbidden"));
  check("Parent cannot download documents", (await req(`/api/documents/${docA.id}`, { cookie: parentA.cookie })).status === 404);

  console.log("\n== 6. Server actions: admission, attendance, marks");
  const adm1 = await submit("/students/new", A.cookie, { firstName: "Neema", lastName: "Mushi", gender: "female", admissionDate: today, classId: seedA.classId, guardianName: "Mama Neema", guardianRelationship: "Mother" }, "firstName");
  const [neema] = await q("select * from students where school_id=$1 and first_name='Neema'", [schA.id]);
  check("Student admitted by owner A with auto admission number", !!neema && /^\d{4}\/\d{4}$/.test(neema.admission_no), adm1.status);
  check("Enrolment and primary guardian were created together", neema && (await q("select 1 from student_enrollments where student_id=$1", [neema.id])).length === 1 && (await q("select 1 from student_guardians where student_id=$1", [neema.id])).length === 1);
  await submit("/students/new", teacherA.cookie, { firstName: "Hacker", lastName: "Teacher", gender: "male", admissionDate: today, classId: seedA.classId }, "firstName").catch(() => undefined);
  check("Teacher cannot admit a student (no students.create)", (await q("select 1 from students where first_name='Hacker'")).length === 0);
  await submit("/students/new", B.cookie, { firstName: "Cross", lastName: "Tenant", gender: "male", admissionDate: today, classId: seedA.classId }, "firstName");
  check("Owner B cannot admit a student into School A's class", (await q("select 1 from students where first_name='Cross'")).length === 0);

  await q("insert into teacher_assignments (school_id,membership_id,class_id) values ($1,$2,$3)", [schA.id, teacherA.membershipId, seedA.classId]);
  const stuIds = (await q("select id from students where school_id=$1 and status='active' and id in (select student_id from student_enrollments where class_id=$2)", [schA.id, seedA.classId])).map((r) => r.id);
  const attFields = { classId: seedA.classId, date: today };
  stuIds.forEach((id, i) => { attFields[`status_${id}`] = i === 0 ? "absent" : "present"; });
  const attRes = await submit(`/attendance?classId=${seedA.classId}&date=${today}`, teacherA.cookie, attFields, "classId");
  const sess = await q("select * from attendance_sessions where school_id=$1 and class_id=$2 and date=$3", [schA.id, seedA.classId, today]);
  check("Assigned teacher recorded attendance", sess.length === 1 && Number((await q("select count(*) n from attendance_records where session_id=$1", [sess[0]?.id]))[0].n) === stuIds.length);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const replayFd = new FormData();
  for (const [k, v] of attRes.hidden) replayFd.append(k, v);
  for (const [k, v] of Object.entries({ ...attFields, date: yesterday })) replayFd.append(k, v);
  await req("/attendance", { cookie: B.cookie, method: "POST", body: replayFd });
  check("Owner B replaying the attendance action cannot record for School A", Number((await q("select count(*) n from attendance_sessions where class_id=$1", [seedA.classId]))[0].n) === 1);
  const replayFd2 = new FormData();
  for (const [k, v] of attRes.hidden) replayFd2.append(k, v);
  for (const [k, v] of Object.entries({ ...attFields, date: yesterday })) replayFd2.append(k, v);
  await req("/attendance", { cookie: parentA.cookie, method: "POST", body: replayFd2 });
  check("Parent replaying the attendance action is refused", Number((await q("select count(*) n from attendance_sessions where class_id=$1", [seedA.classId]))[0].n) === 1);

  const [exam] = await q("insert into examinations (school_id,name,academic_year_id,class_id,grading_scale_id,created_by) values ($1,'Midterm',$2,$3,(select id from grading_scales where school_id=$1 and is_default),$4) returning id", [schA.id, seedA.yearId, seedA.classId, teacherA.userId]);
  const [otherSubject] = await q("insert into subjects (school_id,name) values ($1,'Physics') returning id", [schA.id]);
  await q("insert into class_subjects (school_id,class_id,subject_id) values ($1,$2,$3)", [schA.id, seedA.classId, otherSubject.id]);
  const marksFields = { examId: exam.id, subjectId: seedA.subjectId };
  stuIds.forEach((id) => { marksFields[`score_${id}`] = "78.5"; });
  await submit(`/exams/${exam.id}`, A.cookie, marksFields, "examId"); // owner has results.manage? owner has all
  check("Marks saved with decimals (owner)", Number((await q("select count(*) n from marks where examination_id=$1", [exam.id]))[0].n) === stuIds.length);
  const over = { ...marksFields, subjectId: seedA.subjectId }; stuIds.forEach((id) => { over[`score_${id}`] = "101"; });
  await submit(`/exams/${exam.id}`, A.cookie, over, "examId");
  check("Marks above the maximum are rejected", Number((await q("select count(*) n from marks where examination_id=$1 and score > 100", [exam.id]))[0].n) === 0);

  console.log("\n== 7. Finance integrity");
  const [fc] = await q("insert into fee_categories (school_id,name) values ($1,'Tuition') returning id", [schA.id]);
  const [fs] = await q("insert into fee_structures (school_id,name,academic_year_id,class_id,due_date) values ($1,'T1',$2,$3,'2099-01-01') returning id", [schA.id, seedA.yearId, seedA.classId]);
  await q("insert into fee_items (school_id,structure_id,category_id,amount) values ($1,$2,$3,100000)", [schA.id, fs.id, fc.id]);
  const [inv] = await q("insert into invoices (school_id,invoice_no,student_id,structure_id,academic_year_id,issued_on,due_date,total_amount,created_by) values ($1,$2,$3,$4,$5,$6,'2099-01-01',100000,$7) returning id", [schA.id, `INV-T-${run}`, a1, fs.id, seedA.yearId, today, teacherA.userId]);
  let captured = null;
  const pay = async (key, amount, cookie = A.cookie, student = a1) => {
    const fields = { studentId: student, amount, method: "cash", paidOn: today, payerName: "Parent", idempotencyKey: key, note: "" };
    if (cookie === A.cookie) return submit(`/finance/payments?studentId=${a1}`, cookie, fields, "amount");
    // Other users cannot even see the form, so replay the owner's action fields with THEIR session.
    const fd = new FormData();
    for (const [k, v] of captured) fd.append(k, v);
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return req("/finance/payments", { cookie, method: "POST", body: fd });
  };
  const state = async () => (await q("select i.paid_amount::text p, i.status s, (select count(*) from payments where school_id=$1)::int n, (select count(*) from payment_allocations where invoice_id=i.id)::int al, (select count(*) from receipts where school_id=$1)::int r from invoices i where i.id=$2", [schA.id, inv.id]))[0];
  const first = await pay(`key-${run}-1`, "40000");
  captured = first.hidden;
  let s = await state();
  check("Payment recorded, allocated and receipted", s.n === 1 && s.al === 1 && s.r === 1 && s.p === "40000.00" && s.s === "partial", JSON.stringify(s));
  const dupe = await submit(`/finance/payments?studentId=${a1}`, A.cookie, { studentId: a1, amount: "40000", method: "cash", paidOn: today, idempotencyKey: `key-${run}-1`, note: "" }, "amount");
  s = await state();
  check("Re-submitting the same payment (same idempotency key) does not duplicate it", s.n === 1 && s.p === "40000.00", `${dupe.status} ${JSON.stringify(s)}`);
  await pay(`key-${run}-2`, "70000");
  s = await state();
  check("Overpayment beyond the outstanding balance is rejected", s.n === 1 && s.p === "40000.00", JSON.stringify(s));
  await pay(`key-${run}-3`, "60000.50");
  s = await state();
  check("Amount with outstanding balance exceeded by cents is rejected", s.n === 1);
  await pay(`key-${run}-4`, "60000");
  s = await state();
  check("Final payment settles the invoice exactly (no floating-point drift)", s.n === 2 && s.p === "100000.00" && s.s === "paid", JSON.stringify(s));
  await pay(`key-${run}-5`, "1", teacherA.cookie);
  check("Teacher cannot record payments (server action refuses)", (await state()).n === 2);
  await pay(`key-${run}-6`, "1", parentA.cookie);
  check("Parent cannot record payments", (await state()).n === 2);
  await pay(`key-${run}-7`, "1", B.cookie);
  check("Owner B cannot record a payment against School A's student", (await state()).n === 2);
  check("Parent can read own child's receipt", (await req(`/finance/receipts/${(await q("select id from payments where school_id=$1 limit 1", [schA.id]))[0].id}`, { cookie: parentA.cookie })).status === 200);
  check("Owner B cannot read School A's receipt", isDenied(await req(`/finance/receipts/${(await q("select id from payments where school_id=$1 limit 1", [schA.id]))[0].id}`, { cookie: B.cookie }), "RCT-"));

  console.log("\n== 8. Database constraints (independent of the application)");
  await expectDbError("Invoice cannot reference a student of another school", "insert into invoices (school_id,invoice_no,student_id,academic_year_id,issued_on,due_date,total_amount,created_by) values ($1,'X-1',$2,$3,$4,$4,10,$5)", [schA.id, b1, seedA.yearId, today, teacherA.userId]);
  const [ownerRoleB] = await q("select id from roles where school_id=$1 and key='owner'", [schB.id]);
  await expectDbError("Membership cannot receive a role from another school", "insert into membership_roles (membership_id,role_id,school_id) values ($1,$2,$3)", [teacherA.membershipId, ownerRoleB.id, schA.id]);
  await expectDbError("Enrolment cannot use another school's class", "insert into student_enrollments (school_id,student_id,academic_year_id,class_id,enrolled_on) values ($1,$2,$3,$4,$5)", [schA.id, a2, seedA.yearId, seedB.classId, today]);
  await expectDbError("Zero or negative payments are blocked", "insert into payments (school_id,student_id,amount,method,paid_on,idempotency_key,received_by) values ($1,$2,0,'cash',$3,'zz-0',$4)", [schA.id, a1, today, teacherA.userId]);
  await expectDbError("Idempotency key is unique per school", "insert into payments (school_id,student_id,amount,method,paid_on,idempotency_key,received_by) values ($1,$2,5,'cash',$3,$4,$5)", [schA.id, a1, today, `key-${run}-1`, teacherA.userId]);
  await expectDbError("Marks cannot reference a student from another school", "insert into marks (school_id,examination_id,student_id,subject_id,score,entered_by) values ($1,$2,$3,$4,50,$5)", [schA.id, exam.id, b1, seedA.subjectId, teacherA.userId]);
  const [numType] = await q("select data_type from information_schema.columns where table_name='payments' and column_name='amount'");
  check("Money is stored as NUMERIC", numType.data_type === "numeric");

  console.log("\n== 9. Suspended school");
  await q("update schools set status='suspended' where id=$1", [schB.id]);
  check("Suspended school's owner is redirected away from protected pages", (await req("/dashboard", { cookie: B.cookie })).location.includes("/suspended"));
  check("Suspended school's owner cannot open student data", (await req(`/students/${b1}`, { cookie: B.cookie })).location.includes("/suspended"));
  check("Suspended school's documents are not downloadable", (await req(`/api/documents/${docB.id}`, { cookie: B.cookie })).status === 404);
  const adm2 = await submit("/students/new", B.cookie, { firstName: "Suspended", lastName: "Try", gender: "male", admissionDate: today, classId: seedB.classId }, "firstName").catch(() => ({}));
  check("Suspended school cannot admit students", (await q("select 1 from students where first_name='Suspended'")).length === 0, JSON.stringify(adm2.status));
  check("School A is unaffected by School B's suspension", (await req("/dashboard", { cookie: A.cookie })).status === 200);
} catch (e) {
  failed++;
  console.error("\nTEST RUN ABORTED:", e);
} finally {
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
