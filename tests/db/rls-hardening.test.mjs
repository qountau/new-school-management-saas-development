// Batch A–D (SECURITY-ROLLOUT.md) and the guardian-invitation flow.
// Runs against the disposable local PostgreSQL only (never the real Neon/prod DB).
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, S2, cls, year, term, student1, guardian1, owner1Member, bursarMember;
const sha = (v) => createHash("sha256").update(v, "utf8").digest("hex");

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
const root = (t, p = []) => c.query(t, p);
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "owner2", "bursar", "plain", "parent", "parent2", "nobody"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  // Two schools, each with its own owner — used for cross-tenant checks.
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Imara ${tag}`, `imara-${tag}`, "primary", "Dodoma", null, null, null, "trial", 30])).rows[0].s;
  S2 = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner2, `Amani ${tag}`, `amani-${tag}`, "primary", "Arusha", null, null, null, "trial", 30])).rows[0].s;
  owner1Member = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.owner])).rows[0].id;
  // bursar gets the accountant role in school S
  const email = (await root("select email from auth.users where id=$1", [U.bursar])).rows[0].email;
  const rid = (await root("select id from public.roles where school_id=$1 and key='accountant'", [S])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, email, rid]);
  bursarMember = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.bursar])).rows[0].id;
  // plain gets headmaster in school S: members.manage but NOT school_owner
  const pemail = (await root("select email from auth.users where id=$1", [U.plain])).rows[0].email;
  const hvid = (await root("select id from public.roles where school_id=$1 and key='headmaster'", [S])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, pemail, hvid]);
  // one student + one guardian, linked, in school S
  student1 = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Amina','Test','female','2018-05-05') returning id", [S])).rows[0].id;
  guardian1 = (await as(U.owner, "insert into public.guardians (school_id,full_name,phone,email) values ($1,'Rehema Parent','0712345678','rehema@test.local') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_guardians (school_id,student_id,guardian_id,relationship,is_primary) values ($1,$2,$3,'mother',true)", [S, student1, guardian1]);
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("batch A: own profile only", () => {
  test("a member can update their own profile but not someone else's", async () => {
    await as(U.owner, "update public.profiles set preferred_language='sw' where id=$1", [U.owner]);
    const mine = (await root("select preferred_language from public.profiles where id=$1", [U.owner])).rows[0].preferred_language;
    assert.equal(mine, "sw");
    const r2 = await as(U.bursar, "update public.profiles set preferred_language='en' where id=$1", [U.owner]);
    assert.equal(r2.rowCount, 0);
  });
});

describe("batch B: school profile, settings, campuses", () => {
  test("update_school_profile: settings.manage required; values persist; audited", async () => {
    await denied(as(U.bursar, "select public.update_school_profile($1,'New Name',null,null,null,null,null,null)", [S]), /Permission denied/);
    await as(U.owner, "select public.update_school_profile($1,'Imara Academy','REG-1','info@imara.tz','+255700000000','Dodoma','Dodoma Urban','PO Box 1')", [S]);
    const r = (await root("select name, registration_number, region from public.schools where id=$1", [S])).rows[0];
    assert.equal(r.name, "Imara Academy");
    assert.equal(r.registration_number, "REG-1");
    const audit = (await root("select count(*)::int n from public.audit_logs where school_id=$1 and entity_type='schools'", [S])).rows[0].n;
    assert.ok(audit >= 1, "school profile change is audited");
  });
  test("update_school_settings: validates prefix and language", async () => {
    await denied(as(U.bursar, "select public.update_school_settings($1,'en','dd/MM/yyyy','ABC1',true)", [S]), /Permission denied/);
    await denied(as(U.owner, "select public.update_school_settings($1,'fr','dd/MM/yyyy','ABC1',true)", [S]), /en or sw/);
    await denied(as(U.owner, "select public.update_school_settings($1,'en','dd/MM/yyyy','a b',true)", [S]), /prefix/);
    await as(U.owner, "select public.update_school_settings($1,'sw','d MMM yyyy','IMR26',true)", [S]);
    const r = (await root("select admission_number_prefix, default_language from public.school_settings where school_id=$1", [S])).rows[0];
    assert.equal(r.admission_number_prefix, "IMR26");
    assert.equal(r.default_language, "sw");
  });
  test("add_campus: inserts non-main campus; permission enforced", async () => {
    await denied(as(U.bursar, "select public.add_campus($1,'Branch',null,null)", [S]), /Permission denied/);
    const cid = (await as(U.owner, "select public.add_campus($1,'Branch Campus','BR1','Somewhere') c", [S])).rows[0].c;
    const r = (await root("select is_main, name from public.campuses where id=$1", [cid])).rows[0];
    assert.equal(r.is_main, false);
    assert.equal(r.name, "Branch Campus");
  });
});

describe("batch C: students, guardians, members", () => {
  test("update_student updates only profile columns; permission enforced", async () => {
    await denied(as(U.nobody, "select public.update_student($1,'X',null,'Y','male','2018-05-05',null,null,null)", [student1]), /Permission denied/);
    await as(U.owner, "select public.update_student($1,'Amina2',null,'Test2','female','2018-05-05','Tanzanian','Addr','Prev')", [student1]);
    const r = (await root("select first_name, admission_number, status from public.students where id=$1", [student1])).rows[0];
    assert.equal(r.first_name, "Amina2");
    assert.equal(r.status, "active"); // untouched
  });

  test("set_student_status requires students.archive", async () => {
    await denied(as(U.bursar, "select public.set_student_status($1,'suspended')", [student1]), /students.archive/);
    await as(U.owner, "select public.set_student_status($1,'suspended')", [student1]);
    assert.equal((await root("select status from public.students where id=$1", [student1])).rows[0].status, "suspended");
    await as(U.owner, "select public.set_student_status($1,'active')", [student1]);
  });

  test("update_guardian + set_guardian_relationship", async () => {
    await denied(as(U.nobody, "select public.update_guardian($1,'Name',null,null,null,null)", [guardian1]), /Permission denied/);
    await as(U.owner, "select public.update_guardian($1,'Rehema K.','+255712345678','rehema@test.local','Nurse','Ubungo')", [guardian1]);
    assert.equal((await root("select full_name, occupation from public.guardians where id=$1", [guardian1])).rows[0].full_name, "Rehema K.");
    await as(U.owner, "select public.set_guardian_relationship($1,$2,'father')", [student1, guardian1]);
    assert.equal((await root("select relationship from public.student_guardians where student_id=$1 and guardian_id=$2", [student1, guardian1])).rows[0].relationship, "father");
  });

  test("remove_member: cannot self-remove; non-owner cannot remove owner; access ends, history stays", async () => {
    await denied(as(U.owner, "select public.remove_member($1)", [owner1Member]), /yourself/);
    await denied(as(U.bursar, "select public.remove_member($1)", [owner1Member]), /Permission denied/); // accountant lacks members.manage
    await denied(as(U.plain, "select public.remove_member($1)", [owner1Member]), /owner/);               // headmaster: members.manage, not owner
    await as(U.owner, "select public.remove_member($1)", [bursarMember]);
    const m = (await root("select status from public.school_memberships where id=$1", [bursarMember])).rows[0];
    assert.equal(m.status, "removed");
    assert.equal((await root("select count(*)::int n from public.membership_roles where membership_id=$1", [bursarMember])).rows[0].n, 0);
  });

  test("change_member_role: role replacement, HR sync, and the last-owner rule", async () => {
    // bursar re-added and promoted to teacher: an employee row is created
    const email = (await root("select email from auth.users where id=$1", [U.bursar])).rows[0].email;
    const accRid = (await root("select id from public.roles where school_id=$1 and key='accountant'", [S])).rows[0].id;
    const teacherRid = (await root("select id from public.roles where school_id=$1 and key='teacher'", [S])).rows[0].id;
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, email, accRid]);
    const mid = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.bursar])).rows[0].id;
    await as(U.owner, "select public.change_member_role($1,$2)", [mid, teacherRid]);
    const emp = (await root("select job_title, status from public.employees where membership_id=$1", [mid])).rows[0];
    assert.equal(emp.job_title, "teacher");
    assert.equal(emp.status, "active");
    // the sole owner cannot be demoted
    const ownerRoleId = (await root("select id from public.roles where school_id=$1 and key='school_owner'", [S])).rows[0].id;
    assert.equal((await root("select public.would_remove_last_owner($1,$2) b", [S, owner1Member])).rows[0].b, true);
    await denied(as(U.owner, "select public.change_member_role($1,$2)", [owner1Member, teacherRid]), /at least one active owner/);
    void ownerRoleId;
  });
});

describe("batch D: expenses need a second signature (S2-069)", () => {
  // 'plain' is headmaster in S: holds finance.approve_expense after S2-069, and is a different
  // person from the owner who records. The owner alone cannot bless their own spending.
  const newExpense = async (desc) => {
    const cat = (await as(U.owner, "insert into public.expense_categories (school_id,name) values ($1,$2) returning id",
      [S, `Utilities ${desc}`])).rows[0].id;
    return (await as(U.owner, "insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on) values ($1,$2,$3,'50000','TZS',current_date) returning id,status",
      [S, cat, desc])).rows[0];
  };

  test("a new expense is a request, and does not count as spending", async () => {
    const e = await newExpense("pending water bill");
    assert.equal(e.status, "pending", "recording an expense must not book the spend");
    const spent = (await root("select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved'", [S])).rows[0].s;
    assert.equal(spent, "0", "a pending expense is not spend yet");
  });

  test("the recorder cannot approve, reject or void their own expense", async () => {
    const e = await newExpense("self approval attempt");
    await denied(as(U.owner, "select public.decide_expense($1,'approved')", [e.id]), /recorded yourself/);
    await denied(as(U.owner, "select public.void_expense($1,'erase my own spending')", [e.id]), /recorded yourself/);
    assert.equal((await root("select status from public.expenses where id=$1", [e.id])).rows[0].status, "pending");
  });

  test("a second person approves it, once, and then it counts", async () => {
    const e = await newExpense("approved by headmaster");
    await as(U.plain, "select public.decide_expense($1,'approved','checked the bill')", [e.id]);
    const row = (await root("select status, approved_by, approved_at from public.expenses where id=$1", [e.id])).rows[0];
    assert.equal(row.status, "approved");
    assert.equal(row.approved_by, U.plain, "the approver must be recorded");
    assert.ok(row.approved_at, "the approval time must be recorded");
    await denied(as(U.plain, "select public.decide_expense($1,'approved')", [e.id]), /pending expense/);
    const spent = (await root("select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved'", [S])).rows[0].s;
    assert.equal(spent, "50000.00", "an approved expense is spending");
  });

  test("rejecting needs a reason and is final", async () => {
    const e = await newExpense("rejected bill");
    await denied(as(U.plain, "select public.decide_expense($1,'rejected')", [e.id]), /at least 5/);
    await as(U.plain, "select public.decide_expense($1,'rejected','receipt does not match')", [e.id]);
    const row = (await root("select status, rejection_reason, rejected_by from public.expenses where id=$1", [e.id])).rows[0];
    assert.equal(row.status, "rejected");
    assert.equal(row.rejected_by, U.plain);
    await denied(as(U.plain, "select public.decide_expense($1,'approved')", [e.id]), /pending expense/);
  });

  test("void_expense still needs a reason, works once, and is audited", async () => {
    const e = await newExpense("duplicate water bill");
    await denied(as(U.plain, "select public.void_expense($1,'no')", [e.id]), /at least 5/);
    await as(U.plain, "select public.void_expense($1,'Duplicate entry, recorded twice')", [e.id]);
    assert.equal((await root("select status from public.expenses where id=$1", [e.id])).rows[0].status, "voided");
    await denied(as(U.plain, "select public.void_expense($1,'void it again please')", [e.id]), /pending expense/);
    const audit = (await root("select count(*)::int n from public.audit_logs where school_id=$1 and action='expense.voided'", [S])).rows[0].n;
    assert.ok(audit >= 1, "a void is audited");
  });
});

describe("guardian invitations (parent portal)", () => {
  const token = `gi_test_${tag}`;
  const tokenHash = sha(token);

  test("permission + link validation", async () => {
    await denied(as(U.nobody, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian1, student1, tokenHash]), /Permission denied/);
    await denied(as(U.owner, "select public.create_guardian_invitation($1,$2,'nothex',14)", [guardian1, student1]), /Invalid token hash/);
    // teacher without guardians.manage cannot create either
    await denied(as(U.bursar, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian1, student1, tokenHash]), /Permission denied/);
  });

  test("generate → claim → single use; claim links parent, membership and role", async () => {
    await as(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian1, student1, tokenHash]);
    // wrong token → not found
    await denied(as(U.parent, "select public.claim_guardian_invitation($1)", [sha("gi_wrong")]), /not found/);
    const r = (await as(U.parent, "select public.claim_guardian_invitation($1) r", [tokenHash])).rows[0].r;
    assert.equal(r.student_id, student1);
    assert.equal((await root("select user_id from public.guardians where id=$1", [guardian1])).rows[0].user_id, U.parent);
    const m = (await root("select status from public.school_memberships where school_id=$1 and user_id=$2", [S, U.parent])).rows[0];
    assert.equal(m.status, "active");
    const roleKeys = (await root(
      "select r.key from public.school_memberships m join public.membership_roles mr on mr.membership_id=m.id join public.roles r on r.id=mr.role_id where m.school_id=$1 and m.user_id=$2", [S, U.parent])).rows.map((x) => x.key);
    assert.deepEqual(roleKeys, ["parent"]);
    // replay → already used
    await denied(as(U.parent2, "select public.claim_guardian_invitation($1)", [tokenHash]), /already used/);
  });

  test("superseding: a fresh invitation revokes the previous pending one", async () => {
    // second, independent link in the same school: guardian2 ↔ student2
    const student2 = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Baraka','Test','male','2019-03-03') returning id", [S])).rows[0].id;
    const guardian2 = (await as(U.owner, "insert into public.guardians (school_id,full_name,phone,email) values ($1,'Juma Second','0713','juma@test.local') returning id", [S])).rows[0].id;
    await as(U.owner, "insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'father')", [S, student2, guardian2]);
    const t2 = sha(`gi_test2_${tag}`);
    await as(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian2, student2, t2]);
    const t3 = sha(`gi_test3_${tag}`);
    await as(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian2, student2, t3]);
    await denied(as(U.parent2, "select public.claim_guardian_invitation($1)", [t2]), /no longer valid/);
    await as(U.parent2, "select public.claim_guardian_invitation($1)", [t3]); // this one works
    assert.equal((await root("select user_id from public.guardians where id=$1", [guardian2])).rows[0].user_id, U.parent2);
    // parent2 sees ONLY the second child, never the first
    assert.equal((await as(U.parent2, "select count(*)::int n from public.students where id=$1", [student2])).rows[0].n, 1);
    assert.equal((await as(U.parent2, "select count(*)::int n from public.students where id=$1", [student1])).rows[0].n, 0);
  });

  test("expired invitation cannot be claimed", async () => {
    const t4 = sha(`gi_test4_${tag}`);
    await as(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian1, student1, t4]);
    await root("update public.guardian_invitations set expires_at = now() - interval '1 day' where token_hash=$1", [t4]);
    await denied(as(U.parent2, "select public.claim_guardian_invitation($1)", [t4]), /expired/);
  });

  test("a different account cannot take over an already-owned guardian identity", async () => {
    const student = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Owned','Guardian','female','2018-04-04') returning id", [S])).rows[0].id;
    const guardian = (await as(U.owner, "insert into public.guardians (school_id,full_name,phone,email,user_id) values ($1,'Owned Guardian','0714','owned@test.local',$2) returning id", [S, U.owner])).rows[0].id;
    await as(U.owner, "insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'guardian')", [S, student, guardian]);
    const hash = sha(`gi_owned_${tag}`);
    await as(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [guardian, student, hash]);
    await denied(as(U.parent2, "select public.claim_guardian_invitation($1)", [hash]), /already linked to another account/);
    assert.equal((await root("select user_id from public.guardians where id=$1", [guardian])).rows[0].user_id, U.owner);
  });

  test("revocation immediately hides only the affected child's communications", async () => {
    const other=(await as(U.owner,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Neema','Sibling','female','2019-02-02') returning id",[S])).rows[0].id;
    await as(U.owner,"insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'mother')",[S,other,guardian1]);
    await as(U.owner,"select public.send_message($1,$2,'Amina notice','Private Amina message','email')",[S,student1]);
    await as(U.owner,"select public.send_message($1,$2,'Neema notice','Private Neema message','email')",[S,other]);
    const visible=async(student)=>(await as(U.parent,"select count(*)::int n from public.message_outbox where student_id=$1",[student])).rows[0].n;
    const notices=async(student)=>(await as(U.parent,"select count(*)::int n from public.notifications n join public.message_outbox m on m.school_id=n.school_id and m.id=n.message_outbox_id where m.student_id=$1",[student])).rows[0].n;
    assert.equal(await visible(student1),1);assert.equal(await notices(student1),1);assert.equal(await visible(other),1);
    await as(U.owner,"select public.set_student_guardian_active($1,$2,false)",[student1,guardian1]);
    assert.equal((await as(U.parent,"select public.is_guardian_of($1,$2) b",[S,student1])).rows[0].b,false);
    assert.equal(await visible(student1),0);assert.equal(await notices(student1),0);
    assert.equal(await visible(other),1);assert.equal(await notices(other),1);
    assert.equal((await root("select count(*)::int n from public.audit_logs where school_id=$1 and action='guardian_link.revoked' and entity_id=$2",[S,guardian1])).rows[0].n,1);
    await as(U.owner,"select public.set_student_guardian_active($1,$2,true)",[student1,guardian1]);
    assert.equal(await visible(student1),1);assert.equal(await notices(student1),1);
    assert.ok((await root("select count(*)::int n from public.audit_logs where school_id=$1 and action='guardian_link.activated' and entity_id=$2",[S,guardian1])).rows[0].n>=1);
  });

  test("cross-tenant: an invitation minted in one school grants nothing in another", async () => {
    const s2student = (await as(U.owner2, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Baba','Two','male','2017-01-01') returning id", [S2])).rows[0].id;
    const t5 = sha(`gi_test5_${tag}`);
    await as(U.owner2, "insert into public.guardians (school_id,full_name,phone,email) values ($1,'Dada Two','0711','dada@test.local') returning id", [S2]);
    const g2 = (await root("select id from public.guardians where school_id=$1 and full_name='Dada Two'", [S2])).rows[0].id;
    await as(U.owner2, "insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'father')", [S2, s2student, g2]);
    await as(U.owner2, "select public.create_guardian_invitation($1,$2,$3,14)", [g2, s2student, t5]);
    // same human, different school: still cannot see school 2's child via school 1 context
    assert.equal((await as(U.parent, "select public.is_guardian_of($1,$2) b", [S2, s2student])).rows[0].b, false);
    // and school 1's guardians.manage does not reach school 2's guardian row
    await denied(as(U.owner, "select public.set_student_guardian_active($1,$2,false)", [s2student, g2]), /Permission denied/);
  });
});
