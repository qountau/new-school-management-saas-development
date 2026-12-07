// Database security & integrity test suite (RLS, tenant isolation, finance).
// Run:  node --test tests/db/
// Everything runs inside ONE transaction that is rolled back at the end, so no
// test data remains in the database. Queries run under the `authenticated`
// role with the JWT subject set, using transaction-local PostgreSQL request identity.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);

/** Run SQL as an authenticated end user (RLS applies). `null` = no JWT at all. */
async function as(user, text, params = []) {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}
/**
 * S2-055: money dated before the school's local today now needs a reason for the late entry.
 * Set the transaction-local reason and record the payment in ONE savepoint, so the setting
 * cannot leak out of the call (it is transaction-local, and the harness never commits).
 */
async function asLate(user, reason, text, params = []) {
  await c.query("savepoint late");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    await c.query("select set_config('app.money_backdate_reason', $1, true)", [reason]);
    const r = await c.query(text, params);
    await c.query("release savepoint late");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint late");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
    await c.query("select set_config('app.money_backdate_reason', '', true)");
  }
}
/** Run SQL as the database owner (setup / verification only). Savepoint-protected. */
async function root(text, params = []) {
  await c.query("savepoint r");
  try {
    const r = await c.query(text, params);
    await c.query("release savepoint r");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint r");
    throw e;
  }
}
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));

const U = {}; // users
let A, B; // school ids
const role = {}; // role ids in school A
let year, term, cls, stream, s1, s2, sB, struct, inv1, inv2;

async function newUser(name) {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1, $2)", [uid, `${name}.${tag}@test.local`]);
  return uid;
}
async function addMember(owner, school, user, roleKey) {
  const email = (await root("select email from auth.users where id=$1", [user])).rows[0].email;
  const rid = (await root("select id from public.roles where school_id=$1 and key=$2", [school, roleKey])).rows[0].id;
  await as(owner, "select public.add_school_member($1,$2,$3)", [school, email, rid]);
}

before(async () => {
  await c.connect();
  await c.query("begin");
  await c.query("update public.system_settings set value = 'on' where key = 'self_service_school_registration'"); // tests create schools through register_school
  for (const n of ["ownerA", "ownerB", "adminA", "teacherA", "accountantA", "parentA", "parentX", "outsider", "platform", "nobody"]) {
    U[n] = await newUser(n);
  }
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);

  A = (await as(U.ownerA, "select public.register_school($1,$2,'primary')", ["School A", `school-a-${tag}`])).rows[0].register_school;
  B = (await as(U.ownerB, "select public.register_school($1,$2,'secondary')", ["School B", `school-b-${tag}`])).rows[0].register_school;
  for (const k of ["school_owner", "school_admin", "teacher", "accountant", "parent", "headmaster"]) {
    role[k] = (await root("select id from public.roles where school_id=$1 and key=$2", [A, k])).rows[0].id;
  }
  await addMember(U.ownerA, A, U.adminA, "school_admin");
  await addMember(U.ownerA, A, U.teacherA, "teacher");
  await addMember(U.ownerA, A, U.accountantA, "accountant");

  // Academic structure + students (School A, created through RLS as owner)
  year = (await as(U.ownerA, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [A])).rows[0].id;
  term = (await as(U.ownerA, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'Term 1',1,'2026-01-05','2026-04-01') returning id", [A, year])).rows[0].id;
  cls = (await as(U.ownerA, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Standard 1','primary',1) returning id", [A])).rows[0].id;
  stream = (await as(U.ownerA, "insert into public.streams (school_id,class_id,name) values ($1,$2,'A') returning id", [A, cls])).rows[0].id;
  const mk = async (school, first, user) =>
    (await as(user, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,$2,'Test','female','2018-05-05') returning id, admission_number", [school, first])).rows[0];
  const r1 = await mk(A, "Amina", U.ownerA);
  s1 = r1.id;
  s2 = (await mk(A, "Baraka", U.ownerA)).id;
  sB = (await mk(B, "Zawadi", U.ownerB)).id;
  for (const s of [s1, s2]) {
    // Enrolled from the first day of the academic year. Attendance eligibility became an
    // as-of-date question in Section 6 (a pupil cannot be marked on a register dated before they
    // joined), and this fixture takes a register dated 2026-02-02.
    await as(U.ownerA, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,stream_id,enrolled_on) values ($1,$2,$3,$4,$5,'2026-01-01')", [A, s, year, cls, stream]);
  }
  // Parent A is the guardian of s1 only
  const g = (await as(U.ownerA, "insert into public.guardians (school_id,full_name,phone) values ($1,'Parent A','255700000001') returning id", [A])).rows[0].id;
  await as(U.ownerA, "insert into public.student_guardians (school_id,student_id,guardian_id,relationship,is_primary) values ($1,$2,$3,'mother',true)", [A, s1, g]);
  // Consent flow (S1-018): a typed address grants nothing; the account holder
  // must claim an invitation before the guardian link becomes live.
  await as(U.ownerA, "select public.create_guardian_invitation($1,$2,$3,14)", [g, s1,
    createHash("sha256").update(`consent-${tag}-a`).digest("hex")]);
  await as(U.parentA, "select public.claim_guardian_invitation($1)", [createHash("sha256").update(`consent-${tag}-a`).digest("hex")]);
  const g2 = (await as(U.ownerA, "insert into public.guardians (school_id,full_name) values ($1,'Parent X') returning id", [A])).rows[0].id;
  await as(U.ownerA, "insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'father')", [A, s2, g2]);
  await as(U.ownerA, "select public.create_guardian_invitation($1,$2,$3,14)", [g2, s2,
    createHash("sha256").update(`consent-${tag}-x`).digest("hex")]);
  await as(U.parentX, "select public.claim_guardian_invitation($1)", [createHash("sha256").update(`consent-${tag}-x`).digest("hex")]);

  // Fees: two items, one invoice per student
  const cat1 = (await as(U.accountantA, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [A])).rows[0].id;
  const cat2 = (await as(U.accountantA, "insert into public.fee_categories (school_id,name) values ($1,'Transport') returning id", [A])).rows[0].id;
  struct = (await as(U.accountantA, "insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,'Std 1 fees') returning id", [A, year])).rows[0].id;
  await as(U.accountantA, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount) values ($1,$2,$3,100000.10),($1,$2,$4,50000.20)", [A, struct, cat1, cat2]);
  await as(U.accountantA, "select public.generate_invoices($1,$2,$3,null,'2099-03-01')", [A, struct, term]);
  const invs = (await root("select id, student_id from public.invoices where school_id=$1", [A])).rows;
  inv1 = invs.find((r) => r.student_id === s1).id;
  inv2 = invs.find((r) => r.student_id === s2).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("onboarding", () => {
  test("creates settings, main campus, 9 roles, owner membership and audit event atomically", async () => {
    const q = async (t) => Number((await root(t, [A])).rows[0].n);
    assert.equal(await q("select count(*) n from public.school_settings where school_id=$1"), 1);
    assert.equal(await q("select count(*) n from public.campuses where school_id=$1 and is_main"), 1);
    assert.equal(await q("select count(*) n from public.roles where school_id=$1"), 9);
    assert.equal(await q("select count(*) n from public.audit_logs where school_id=$1 and action='school.registered'"), 1);
    const owner = await root(
      "select r.key from public.membership_roles mr join public.roles r on r.id=mr.role_id join public.school_memberships m on m.id=mr.membership_id where m.user_id=$1 and m.school_id=$2",
      [U.ownerA, A],
    );
    assert.deepEqual(owner.rows.map((r) => r.key), ["school_owner"]);
  });
  test("a failed registration leaves nothing behind", async () => {
    const before = Number((await root("select count(*) n from public.schools")).rows[0].n);
    await denied(as(U.outsider, "select public.register_school('Dup',$1,'primary')", [`school-a-${tag}`]), /duplicate|unique/i);
    await denied(as(U.outsider, "select public.register_school('Bad','Bad Slug!','primary')"), /slug/i);
    await denied(as(U.outsider, "select public.register_school('Xylo','valid-slug-x','nursery')"), /school type/i);
    assert.equal(Number((await root("select count(*) n from public.schools")).rows[0].n), before);
  });
  test("requires authentication", async () => {
    await denied(as(null, "select public.register_school('Anon School','anon-school-x','primary')"), /Authentication required/);
  });
});

describe("tenant isolation", () => {
  test("School A owner only sees School A rows", async () => {
    assert.deepEqual((await as(U.ownerA, "select id from public.schools")).rows.map((r) => r.id), [A]);
    const st = await as(U.ownerA, "select school_id from public.students");
    assert.ok(st.rows.length === 2 && st.rows.every((r) => r.school_id === A));
    assert.equal((await as(U.ownerA, "select 1 from public.students where id=$1", [sB])).rowCount, 0);
    assert.equal((await as(U.ownerA, "select 1 from public.audit_logs where school_id=$1", [B])).rowCount, 0);
  });
  test("School A user cannot insert into or modify School B", async () => {
    await denied(as(U.ownerA, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'X','Y','male','2018-01-01')", [B]), /row-level security/);
    const up = await as(U.ownerA, "update public.students set first_name='Hacked' where id=$1", [sB]);
    assert.equal(up.rowCount, 0);
    assert.equal((await root("select first_name from public.students where id=$1", [sB])).rows[0].first_name, "Zawadi");
    await denied(as(U.ownerA, "select public.record_payment($1,$2,1000,'cash',null,null,null,$3)", [B, sB, id()]), /Permission denied/);
    await denied(as(U.ownerA, "select public.add_school_member($1,$2,$3)", [B, `outsider.${tag}@test.local`, role.parent]), /Permission denied/);
  });
  test("a user without membership sees nothing protected", async () => {
    for (const t of ["schools", "students", "guardians", "invoices", "payments", "campuses", "roles", "school_memberships", "audit_logs"]) {
      let n = 0;
      try { n = (await as(U.nobody, `select 1 from public.${t}`)).rowCount; } catch { n = 0; }
      assert.equal(n, 0, `${t} must be empty for a non-member`);
    }
  });
  test("cross-school references are rejected by composite foreign keys", async () => {
    const classB = (await as(U.ownerB, "insert into public.classes (school_id,name,level_group) values ($1,'Form 1','secondary') returning id", [B])).rows[0].id;
    await denied(root("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id,status) values ($1,$2,$3,$4,'left')", [A, s1, year, classB]), /foreign key/i);
    const mB = (await root("select id from public.school_memberships where school_id=$1 limit 1", [B])).rows[0].id;
    await denied(root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [A, mB, role.teacher]), /foreign key/i);
  });
  test("document paths must be prefixed by the owning school", async () => {
    await denied(as(U.ownerA, "insert into public.student_documents (school_id,student_id,doc_type,file_path,file_name,mime_type,size_bytes) values ($1,$2,'other',$3,'x.pdf','application/pdf',100)", [A, s1, `${B}/x.pdf`]), /check/i);
    const ok = await as(U.ownerA, "insert into public.student_documents (school_id,student_id,doc_type,file_path,file_name,mime_type,size_bytes) values ($1,$2,'other',$3,'x.pdf','application/pdf',100) returning id", [A, s1, `${A}/${s1}/x.pdf`]);
    assert.equal(ok.rowCount, 1);
  });
});

describe("suspended schools", () => {
  test("a suspended school blocks every protected read and write; reactivation restores access", async () => {
    await denied(as(U.ownerA, "select public.platform_set_school_status($1,'suspended','non-payment')", [A]), /Platform administrator/);
    await as(U.platform, "select public.platform_set_school_status($1,'suspended','Non-payment of subscription')", [A]);
    assert.equal((await as(U.ownerA, "select 1 from public.students")).rowCount, 0);
    assert.equal((await as(U.ownerA, "select 1 from public.schools")).rowCount, 0);
    await denied(as(U.ownerA, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'S','T','male','2018-01-01')", [A]), /row-level security/);
    assert.equal((await as(U.ownerA, "select public.has_permission($1,'students.view') ok", [A])).rows[0].ok, false);
    const mine = await as(U.ownerA, "select school_status from public.my_schools()");
    assert.equal(mine.rows[0].school_status, "suspended");
    await as(U.platform, "select public.platform_set_school_status($1,'active','Subscription paid')", [A]);
    assert.equal((await as(U.ownerA, "select 1 from public.students")).rowCount, 2);
  });
  test("a suspended membership loses access", async () => {
    const m = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.teacherA])).rows[0].id;
    // This used to be probed by counting students. Since Section 4 a teacher only sees the
    // pupils in classes they are assigned to (owner decision, S4-06), and this teacher has no
    // assignments — so a student count would be 0 either way and would prove nothing about
    // suspension. Assert the membership itself, which is what the test is about.
    assert.equal((await as(U.teacherA, "select public.is_school_member($1) v", [A])).rows[0].v, true, "positive control");
    await as(U.ownerA, "select public.set_membership_status($1,'suspended')", [m]);
    assert.equal((await as(U.teacherA, "select public.is_school_member($1) v", [A])).rows[0].v, false);
    assert.equal((await as(U.teacherA, "select 1 from public.students")).rowCount, 0);
    await as(U.ownerA, "select public.set_membership_status($1,'active')", [m]);
    assert.equal((await as(U.teacherA, "select public.is_school_member($1) v", [A])).rows[0].v, true);
  });
});

describe("platform administrator boundary", () => {
  test("a school owner is not a platform admin and cannot become one", async () => {
    assert.equal((await as(U.ownerA, "select public.is_platform_admin() v")).rows[0].v, false);
    await denied(as(U.ownerA, "insert into public.platform_admins (user_id) values ($1)", [U.ownerA]), /permission denied/);
    await denied(as(U.ownerA, "select public.platform_list_schools()"), /Platform administrator/);
    await denied(as(U.ownerA, "select * from public.platform_admins"), /permission denied/);
  });
  test("a platform admin sees school metadata but NOT student or finance records", async () => {
    assert.ok((await as(U.platform, "select * from public.platform_list_schools()")).rowCount >= 2);
    for (const t of ["students", "guardians", "invoices", "payments", "attendance_records"]) {
      assert.equal((await as(U.platform, `select 1 from public.${t}`)).rowCount, 0, t);
    }
  });
});

describe("roles and escalation", () => {
  test("an admin with members.manage cannot hand out ownership or permissions they lack", async () => {
    const email = `outsider.${tag}@test.local`;
    await denied(as(U.adminA, "select public.add_school_member($1,$2,$3)", [A, email, role.school_owner]), /not allowed/);
    await denied(as(U.adminA, "select public.add_school_member($1,$2,$3)", [A, email, role.accountant]), /not allowed/); // admin lacks finance.*
    const custom = (await as(U.ownerA, "insert into public.roles (school_id,key,name) values ($1,'librarian','Librarian') returning id", [A])).rows[0].id;
    const perm = (await root("select id from public.permissions where key='finance.record_payment'")).rows[0].id;
    await denied(as(U.adminA, "insert into public.role_permissions (school_id,role_id,permission_id) values ($1,$2,$3)", [A, custom, perm]), /row-level security|cannot grant/);
  });
  test("a teacher cannot manage members or roles", async () => {
    await denied(as(U.teacherA, "insert into public.roles (school_id,key,name) values ($1,'x','X')", [A]), /row-level security/);
    await denied(as(U.teacherA, "insert into public.membership_roles (school_id,membership_id,role_id) select $1, id, $2 from public.school_memberships where user_id=$3", [A, role.school_owner, U.teacherA]), /row-level security|not allowed/);
  });
  test("system roles cannot be edited and the last owner cannot be removed", async () => {
    assert.equal((await as(U.ownerA, "update public.roles set name='Hacked' where id=$1", [role.school_owner])).rowCount, 0);
    const m = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.ownerA])).rows[0].id;
    await denied(root("delete from public.membership_roles where membership_id=$1 and role_id=$2", [m, role.school_owner]), /at least one active owner/);
  });
  test("school_memberships cannot be written directly by users", async () => {
    await denied(as(U.ownerA, "insert into public.school_memberships (school_id,user_id) values ($1,$2)", [A, U.outsider]), /permission denied/);
    await denied(as(U.ownerA, "update public.schools set status='suspended' where id=$1", [A]), /permission denied/);
  });
});

describe("parents and guardians", () => {
  test("a parent sees only the linked child", async () => {
    const r = await as(U.parentA, "select id from public.students");
    assert.deepEqual(r.rows.map((x) => x.id), [s1]);
    assert.equal((await as(U.parentA, "select 1 from public.students where id=$1", [s2])).rowCount, 0);
    assert.equal((await as(U.parentA, "select 1 from public.student_enrollments where student_id=$1", [s2])).rowCount, 0);
    assert.equal((await as(U.parentA, "select 1 from public.guardians")).rowCount, 1); // only self
  });
  test("a parent sees own child's invoices but not another child's, and cannot write money", async () => {
    assert.deepEqual((await as(U.parentA, "select invoice_id from public.invoice_balances")).rows.map((r) => r.invoice_id), [inv1]);
    assert.equal((await as(U.parentA, "select 1 from public.invoices where id=$1", [inv2])).rowCount, 0);
    await denied(as(U.parentA, "select public.record_payment($1,$2,1000,'cash',null,null,null,$3)", [A, s1, id()]), /Permission denied/);
    await denied(as(U.parentA, "update public.invoices set total_amount=1 where id=$1", [inv1]), /permission denied/);
    await denied(as(U.parentA, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'S','T','male','2018-01-01')", [A]), /row-level security/);
    assert.equal((await as(U.parentA, "select 1 from public.audit_logs")).rowCount, 0);
  });
});

describe("permission enforcement", () => {
  test("a teacher cannot perform financial operations", async () => {
    assert.equal((await as(U.teacherA, "select 1 from public.invoices")).rowCount, 0);
    assert.equal((await as(U.teacherA, "select 1 from public.payments")).rowCount, 0);
    await denied(as(U.teacherA, "select public.record_payment($1,$2,1000,'cash',null,null,null,$3)", [A, s1, id()]), /Permission denied/);
    await denied(as(U.teacherA, "select public.generate_invoices($1,$2,null,null,null)", [A, struct]), /Permission denied/);
    await denied(as(U.teacherA, "insert into public.expenses (school_id,category_id,description,amount) values ($1,$2,'x',1)", [A, id()]), /row-level security|foreign key/);
  });
  test("an accountant cannot read student documents or approve refunds", async () => {
    assert.equal((await as(U.accountantA, "select 1 from public.student_documents")).rowCount, 0);
    await denied(as(U.accountantA, "select public.reverse_payment($1,$2,'reversal','mistake')", [A, id()]), /Permission denied/);
  });
  test("audit log is only readable with audit.view and is append-only", async () => {
    assert.equal((await as(U.teacherA, "select 1 from public.audit_logs")).rowCount, 0);
    assert.ok((await as(U.ownerA, "select 1 from public.audit_logs")).rowCount > 0);
    await denied(root("update public.audit_logs set action='x'"), /append-only/);
    await denied(root("delete from public.audit_logs"), /append-only/);
    const leaked = await root("select 1 from public.audit_logs where metadata::text ilike '%Amina%'");
    assert.equal(leaked.rowCount, 0, "audit metadata must not contain personal data");
  });
});

describe("attendance", () => {
  let rec;
  test("a teacher records attendance but cannot edit or correct it", async () => {
    // Since Section 4 a teacher only touches the classes they are assigned to (owner decision,
    // S4-06), so this teacher needs the assignment a real form teacher would have. The
    // assertion that a teacher with NO assignment cannot open a register is below.
    const membership = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.teacherA])).rows[0].id;
    await root("insert into public.teacher_assignments (school_id,academic_year_id,membership_id,class_id,stream_id,is_class_teacher) values ($1,$2,$3,$4,$5,true) on conflict do nothing", [A, year, membership, cls, stream]);
    const sess = (await as(U.teacherA, "insert into public.attendance_sessions (school_id,class_id,stream_id,attendance_date) values ($1,$2,$3,'2026-02-02') returning id", [A, cls, stream])).rows[0].id;
    rec = (await as(U.teacherA, "insert into public.attendance_records (school_id,session_id,student_id,status) values ($1,$2,$3,'absent') returning id", [A, sess, s1])).rows[0].id;
    await denied(as(U.teacherA, "insert into public.attendance_sessions (school_id,class_id,stream_id,attendance_date) values ($1,$2,$3,'2026-02-02')", [A, cls, stream]), /duplicate|unique/i);
    // A teacher may not open a register for a class they do not teach.
    const classC = (await as(U.ownerA, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form 9','primary',1) returning id", [A])).rows[0].id;
    await denied(as(U.teacherA, "insert into public.attendance_sessions (school_id,class_id,attendance_date) values ($1,$2,'2026-02-03')", [A, classC]), /row-level security/);
    await denied(as(U.teacherA, "update public.attendance_records set status='present' where id=$1", [rec]), /permission denied/);
    await denied(as(U.teacherA, "select public.correct_attendance($1,$2,'present','was present')", [A, rec]), /Permission denied/);
  });
  test("an authorised user corrects with a reason and the correction is recorded", async () => {
    const ao = await newUser("acadofficer");
    await addMember(U.ownerA, A, ao, "academic_officer");
    await as(ao, "select public.correct_attendance($1,$2,'excused','Doctor note received')", [A, rec]);
    assert.equal((await root("select status from public.attendance_records where id=$1", [rec])).rows[0].status, "excused");
    const c1 = (await root("select old_status,new_status,corrected_by from public.attendance_corrections where record_id=$1", [rec])).rows[0];
    assert.deepEqual([c1.old_status, c1.new_status, c1.corrected_by], ["absent", "excused", ao]);
    await denied(as(ao, "select public.correct_attendance($1,$2,'late','x')", [A, rec]), /check|reason/i);
  });
  test("a parent sees attendance of own child only", async () => {
    assert.equal((await as(U.parentA, "select 1 from public.attendance_records")).rowCount, 1);
    assert.equal((await as(U.parentX, "select 1 from public.attendance_records")).rowCount, 0);
  });
});

describe("finance integrity", () => {
  test("NUMERIC arithmetic is exact (no floating point)", async () => {
    const t = (await root("select total_amount::text t from public.invoices where id=$1", [inv1])).rows[0].t;
    assert.equal(t, "150000.30");
  });
  test("payment is idempotent: the same key never creates a second payment or receipt", async () => {
    const key = `idem-${tag}-1`;
    const args = [A, s1, "50000.10", "mobile_money", "MPESA123ABC", "2026-02-10", "Parent A", key];
    // 2026-02-10 is in the past, so this is a late entry and names its reason (S2-055).
    const p1 = (await asLate(U.accountantA, "bank statement arrived late", "select public.record_payment($1,$2,$3,$4,$5,$6,$7,$8) p", args)).rows[0].p;
    const p2 = (await asLate(U.accountantA, "bank statement arrived late", "select public.record_payment($1,$2,$3,$4,$5,$6,$7,$8) p", args)).rows[0].p;
    assert.equal(p1, p2);
    assert.equal(Number((await root("select count(*) n from public.payments where idempotency_key=$1", [key])).rows[0].n), 1);
    assert.equal(Number((await root("select count(*) n from public.receipts where payment_id=$1", [p1])).rows[0].n), 1);
    await denied(as(U.accountantA, "select public.record_payment($1,$2,'1.00','cash',null,null,null,$3)", [A, s1, key]), /different payment/);
  });
  test("the same bank/mobile reference cannot be recorded twice", async () => {
    // A same-day reference is used so the duplicate check, not the late-entry rule, is
    // what answers here. It gets its own invoice so the balance asserted below is
    // untouched by this test.
    const own = (await root(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'TZS',1000,current_date,current_date + 30,'issued') returning id`,
      [A, s1, year, `DUP-${tag}`])).rows[0].id;
    const ref = `MPESA-DUP-${tag}`;
    await as(U.accountantA, "select public.record_payment($1,$2,'1000','mobile_money',$3,current_date,null,$4,$5)", [A, s1, ref, `idem-${tag}-refA`, own]);
    await denied(as(U.accountantA, "select public.record_payment($1,$2,'1000','mobile_money',$3,current_date,null,$4,$5)", [A, s1, ref, `idem-${tag}-refB`, own]), /unique|duplicate|already been used/i);
  });
  test("allocation, balance, overpayment protection and reversal", async () => {
    const bal = async () => (await root("select balance::text b, payment_status s from public.invoice_balances where invoice_id=$1", [inv1])).rows[0];
    assert.deepEqual(await bal(), { b: "100000.20", s: "partially_paid" });
    await denied(as(U.accountantA, "select public.record_payment($1,$2,'100000.21','cash',null,null,null,$3)", [A, s1, `idem-${tag}-3`]), /exceeds the outstanding/);
    const p = (await as(U.accountantA, "select public.record_payment($1,$2,'100000.20','cash',null,null,null,$3) p", [A, s1, `idem-${tag}-4`])).rows[0].p;
    assert.deepEqual(await bal(), { b: "0.00", s: "paid" });
    await denied(as(U.accountantA, "select public.reverse_payment($1,$2,'reversal','Entered in error')", [A, p]), /Permission denied/);
    await as(U.ownerA, "select public.reverse_payment($1,$2,'reversal','Entered in error')", [A, p]);
    assert.deepEqual(await bal(), { b: "100000.20", s: "partially_paid" });
    await denied(as(U.ownerA, "select public.reverse_payment($1,$2,'reversal','Again please')", [A, p]), /already reversed/);
  });
  test("confirmed financial records cannot be edited or deleted, even by the owner", async () => {
    const p = (await root("select id from public.payments where school_id=$1 limit 1", [A])).rows[0].id;
    await denied(as(U.ownerA, "update public.payments set amount=1 where id=$1", [p]), /permission denied/);
    await denied(as(U.ownerA, "delete from public.payments where id=$1", [p]), /permission denied/);
    await denied(root("update public.payments set amount=1 where id=$1", [p]), /only be moved to reversed/);
    await denied(root("delete from public.payments where id=$1", [p]), /cannot be deleted/);
    await denied(root("delete from public.receipts"), /append-only/);
    await denied(root("update public.invoices set total_amount=1 where id=$1", [inv1]), /only be voided/);
  });
  test("invoices with payments cannot be voided; adjustments respect the balance", async () => {
    await denied(as(U.accountantA, "select public.void_invoice($1,$2,'Created by mistake')", [A, inv1]), /payment history/);
    await denied(as(U.accountantA, "select public.adjust_invoice($1,$2,'discount','decrease','999999','Too large')", [A, inv2]), /exceeds the outstanding/);
    await denied(as(U.accountantA, "select public.adjust_invoice($1,$2,'waiver','decrease','10','Hardship case')", [A, inv2]), /approval/);
    await as(U.accountantA, "select public.adjust_invoice($1,$2,'discount','decrease','50000.30','Sibling discount')", [A, inv2]);
    assert.equal((await root("select balance::text b from public.invoice_balances where invoice_id=$1", [inv2])).rows[0].b, "100000.00");
    // Voiding is only legal before any money moved on the invoice (S1-015).
    await as(U.accountantA, "select public.void_invoice($1,$2,'Wrong class billed')", [A, inv2]);
    assert.equal((await root("select payment_status s from public.invoice_balances where invoice_id=$1", [inv2])).rows[0].s, "void");
  });
  test("an unpaid invoice past its due date is reported as overdue", async () => {
    const s3 = (await as(U.ownerA, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Late','Payer','male','2018-02-02') returning id", [A])).rows[0].id;
    await as(U.ownerA, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [A, s3, year, cls]);
    assert.equal((await as(U.accountantA, "select public.generate_invoices($1,$2,$3,$4,'2020-01-01') n", [A, struct, term, s3])).rows[0].n, 1);
    const st = await as(U.accountantA, "select payment_status s from public.invoice_balances where student_id=$1", [s3]);
    assert.equal(st.rows[0].s, "overdue");
  });
  test("invoice generation is not duplicated on a second run", async () => {
    const n = await as(U.accountantA, "select public.generate_invoices($1,$2,$3,null,'2099-03-01') n", [A, struct, term]);
    assert.equal(n.rows[0].n, 1); // only the student whose invoice was voided gets a new one
  });
});
