// Two-school adversarial regression tests. Synthetic fixtures are rolled back.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const users = Object.fromEntries(["platform", "ownerA", "ownerB", "teacher", "parent"].map(x => [x, uid()]));
let A, B, examA, examB, announcementB, student, studentB, guardian;
async function as(role, user, sql, params = []) {
  await c.query("savepoint call_scope");
  try {
    await c.query(`set local role ${role}`);
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user || ""]);
    const result = await c.query(sql, params);
    await c.query("release savepoint call_scope");
    return result;
  } catch (error) {
    await c.query("rollback to savepoint call_scope");
    throw error;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const sms = (sql, params) => as("sms_service", null, sql, params);
const root = (sql, params) => c.query(sql, params);
before(async () => {
  await c.connect(); await c.query("begin");
  for (const [name, id] of Object.entries(users)) await root("insert into auth.users(id,email) values($1,$2)",[id,`${name}.${tag}@test.local`]);
  await root("insert into public.platform_admins(user_id) values($1)",[users.platform]);
  A=(await auth(users.platform,"select public.platform_create_school($1,$2,$3,$4) id",[users.ownerA,`School A ${tag}`,`s1-a-${tag}`,"primary"])).rows[0].id;
  B=(await auth(users.platform,"select public.platform_create_school($1,$2,$3,$4) id",[users.ownerB,`School B ${tag}`,`s1-b-${tag}`,"primary"])).rows[0].id;
  const role=(await root("select id from public.roles where school_id=$1 and key='teacher'",[A])).rows[0].id;
  await auth(users.ownerA,"select public.add_school_member($1,$2,$3)",[A,`teacher.${tag}@test.local`,role]);
  async function exam(school, owner) {
    const year=(await root("insert into public.academic_years(school_id,name,starts_on,ends_on) values($1,'Test year','2025-01-01','2025-12-31') returning id",[school])).rows[0].id;
    return (await auth(owner,"insert into public.exams(school_id,academic_year_id,name,held_on) values($1,$2,'Test exam',current_date) returning id",[school,year])).rows[0].id;
  }
  examA=await exam(A,users.ownerA); examB=await exam(B,users.ownerB);
  announcementB=(await auth(users.ownerB,"insert into public.announcements(school_id,title,body,audience,status) values($1,'Notice B','Test notice','staff','published') returning id",[B])).rows[0].id;
  student=(await auth(users.ownerA,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Test','Child','female','2018-01-01') returning id",[A])).rows[0].id;
  studentB=(await auth(users.ownerB,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Other','Child','male','2018-01-01') returning id",[B])).rows[0].id;
  await root("insert into public.school_memberships(school_id,user_id) values($1,$2)",[A,users.parent]);
  guardian=(await auth(users.ownerA,"insert into public.guardians(school_id,full_name,phone,user_id) values($1,'Test guardian','+255700000001',$2) returning id",[A,users.parent])).rows[0].id;
  await auth(users.ownerA,"insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[A,student,guardian]);
});
after(async()=>{await c.query("rollback"); await c.end();});

test("teacher can read own exam but not another school's exam by id or list",async()=>{
  assert.equal((await auth(users.teacher,"select id from public.exams where id=$1",[examA])).rowCount,1);
  assert.equal((await auth(users.teacher,"select id from public.exams where id=$1",[examB])).rowCount,0);
  assert.equal((await auth(users.teacher,"select id from public.exams where school_id=$1",[B])).rowCount,0);
  await root("update public.school_memberships set status='suspended' where school_id=$1 and user_id=$2",[A,users.teacher]);
  assert.equal((await auth(users.teacher,"select id from public.exams where id=$1",[examA])).rowCount,0);
  await root("update public.school_memberships set status='active' where school_id=$1 and user_id=$2",[A,users.teacher]);
});
test("multi-school membership does not transfer teacher permissions to another school",async()=>{
  await root("insert into public.school_memberships(school_id,user_id) values($1,$2)",[B,users.teacher]);
  try {
    assert.equal((await auth(users.teacher,"select public.has_permission($1,'results.view') v",[A])).rows[0].v,true);
    assert.equal((await auth(users.teacher,"select public.has_permission($1,'results.view') v",[B])).rows[0].v,false);
    assert.equal((await auth(users.teacher,"select id from public.exams where id=$1",[examB])).rowCount,0);
    assert.equal((await auth(users.teacher,"select id from public.exams where id=$1",[examA])).rowCount,1);
    await root("update public.school_memberships set status='suspended' where school_id=$1 and user_id=$2",[A,users.teacher]);
    assert.equal((await auth(users.teacher,"select public.has_permission($1,'results.view') v",[A])).rows[0].v,false);
    assert.equal((await auth(users.teacher,"select id from public.exams where id=$1",[examA])).rowCount,0);
  } finally {
    await root("update public.school_memberships set status='active' where school_id=$1 and user_id=$2",[A,users.teacher]);
    await root("delete from public.school_memberships where school_id=$1 and user_id=$2",[B,users.teacher]);
  }
});
test("foreign role and membership identifiers cannot be used for own-school management",async()=>{
  const foreignRole=(await root("select id from public.roles where school_id=$1 and key='teacher'",[B])).rows[0].id;
  const foreignMembership=(await root("select id from public.school_memberships where school_id=$1 and user_id=$2",[B,users.ownerB])).rows[0].id;
  await assert.rejects(auth(users.ownerA,"select public.add_school_member($1,$2,$3)",[A,`parent.${tag}@test.local`,foreignRole]),/not allowed|permission denied/i);
  await assert.rejects(auth(users.ownerA,"select public.set_membership_status($1,'suspended')",[foreignMembership]),/permission denied/i);
  assert.equal((await root("select status from public.school_memberships where id=$1",[foreignMembership])).rows[0].status,'active');
});
test("exam status RPC denies cross-school callers before revealing status or existence",async()=>{
  await assert.rejects(auth(users.teacher,"select public.set_exam_status($1,$2,'draft')",[B,examB]),/permission denied/i);
  await assert.rejects(auth(users.teacher,"select public.set_exam_status($1,$2,'draft')",[B,uid()]),/permission denied/i);
  await auth(users.ownerA,"select public.set_exam_status($1,$2,'pending')",[A,examA]);
  assert.equal((await root("select status from public.exams where id=$1",[examA])).rows[0].status,'pending');
});
test("guardians can read only current published results for their linked child",async()=>{
  const subject=(await root("insert into public.subjects(school_id,name) values($1,'Portal results test') returning id",[A])).rows[0].id;
  await root("update public.exams set status='draft' where school_id=$1 and id=$2",[A,examA]);
  const result=(await root("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,entered_by) values($1,$2,$3,$4,75,$5) returning id",[A,examA,student,subject,users.ownerA])).rows[0].id;
  const old=(await root("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,entered_by,is_current) values($1,$2,$3,$4,70,$5,false) returning id",[A,examA,student,subject,users.ownerA])).rows[0].id;
  const otherStudent=(await root("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Unlinked','Child','male','2018-01-01') returning id",[A])).rows[0].id;
  const otherResult=(await root("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,entered_by) values($1,$2,$3,$4,80,$5) returning id",[A,examA,otherStudent,subject,users.ownerA])).rows[0].id;
  const studentUser=uid();
  await root("insert into auth.users(id,email) values($1,$2)",[studentUser,`student.${tag}@test.local`]);
  await root("insert into public.school_memberships(school_id,user_id) values($1,$2)",[A,studentUser]);
  await root("update public.school_settings set student_portal_enabled=true where school_id=$1",[A]);
  await root("update public.students set user_id=$1 where school_id=$2 and id=$3",[studentUser,A,student]);
  assert.equal((await auth(users.ownerA,"select id from public.exam_results where id=$1",[result])).rowCount,1);
  assert.equal((await auth(users.ownerA,"select id from public.exam_results where id=$1",[old])).rowCount,1);
  assert.equal((await auth(users.parent,"select id from public.exam_results where id=$1",[result])).rowCount,0);
  await root("update public.exams set status='published' where school_id=$1 and id=$2",[A,examA]);
  assert.equal((await auth(users.parent,"select id from public.exam_results where id=$1",[result])).rowCount,1);
  assert.equal((await auth(users.parent,"select public.portal_can_view_published_exam($1,$2,$3) ok",[A,examA,otherStudent])).rows[0].ok,false);
  assert.equal((await auth(users.teacher,"select public.portal_can_view_published_exam($1,$2,null) ok",[A,examA])).rows[0].ok,false);
  await assert.rejects(as("anon",null,"select public.portal_can_view_published_exam($1,$2,null)",[A,examA]),/permission denied/i);
  await assert.rejects(sms("select public.portal_can_view_published_exam($1,$2,null)",[A,examA]),/permission denied/i);
  assert.equal((await auth(users.parent,"select id from public.exam_results where id=$1",[old])).rowCount,0);
  assert.equal((await auth(users.parent,"select id from public.exam_results where id=$1",[otherResult])).rowCount,0);
  assert.equal((await auth(studentUser,"select id from public.exam_results where id=$1",[result])).rowCount,1);
  assert.equal((await auth(studentUser,"select id from public.exam_results where id=$1",[otherResult])).rowCount,0);
  assert.equal((await auth(users.parent,"select e.id from public.exams e join public.exam_results r on r.school_id=e.school_id and r.exam_id=e.id where e.id=$1 and r.student_id=$2",[examA,student])).rowCount,1);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,false)",[student,guardian]);
  assert.equal((await auth(users.parent,"select id from public.exam_results where id=$1",[result])).rowCount,0);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,true)",[student,guardian]);
});
test("guardian and member mutation RPCs do not reveal foreign record existence",async()=>{
  const foreignGuardian=(await root("insert into public.guardians(school_id,full_name,phone) values($1,'Other guardian','+255700000002') returning id",[B])).rows[0].id;
  await root("insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[B,studentB,foreignGuardian]);
  const foreignMember=(await root("select id from public.school_memberships where school_id=$1 and user_id=$2",[B,users.ownerB])).rows[0].id;
  const teacherRole=(await root("select id from public.roles where school_id=$1 and key='teacher'",[A])).rows[0].id;
  const cases=[
    ["update guardian","select public.update_guardian($1,'Updated guardian',null,null,null,null)",[foreignGuardian],[uid()]],
    ["guardian active","select public.set_student_guardian_active($1,$2,false)",[studentB,foreignGuardian],[uid(),uid()]],
    ["guardian relationship","select public.set_guardian_relationship($1,$2,'mother')",[studentB,foreignGuardian],[uid(),uid()]],
    ["change role","select public.change_member_role($1,$2)",[foreignMember,teacherRole],[uid(),teacherRole]],
    ["remove member","select public.remove_member($1)",[foreignMember],[uid()]],
  ];
  const differences=[];
  for(const [label,sql,foreign,missing] of cases){
    const denied=async params=>{let e;try{await auth(users.ownerA,sql,params);}catch(error){e=error;}assert.ok(e,`${label} should be denied`);return {code:e.code,message:e.message};};
    const actual=await denied(foreign),expected=await denied(missing);
    if(actual.code!==expected.code||actual.message!==expected.message)differences.push({label,actual,expected});
  }
  assert.deepEqual(differences,[]);
  await auth(users.ownerA,"select public.update_guardian($1,'Updated guardian',null,null,null,null)",[guardian]);
  assert.equal((await root("select full_name from public.guardians where id=$1",[guardian])).rows[0].full_name,'Updated guardian');
  await auth(users.ownerA,"select public.set_guardian_relationship($1,$2,'mother')",[student,guardian]);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,false)",[student,guardian]);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,true)",[student,guardian]);
  assert.equal((await root("select relationship from public.student_guardians where school_id=$1 and student_id=$2 and guardian_id=$3",[A,student,guardian])).rows[0].relationship,'mother');
  const newUser=uid();await root("insert into auth.users(id,email) values($1,$2)",[newUser,`member.${tag}@test.local`]);
  const member=(await auth(users.ownerA,"select public.add_school_member($1,$2,$3) id",[A,`member.${tag}@test.local`,teacherRole])).rows[0].id;
  const receptionist=(await root("select id from public.roles where school_id=$1 and key='receptionist'",[A])).rows[0].id;
  await auth(users.ownerA,"select public.change_member_role($1,$2)",[member,receptionist]);
  assert.equal((await root("select role_id from public.membership_roles where membership_id=$1",[member])).rows[0].role_id,receptionist);
  await auth(users.ownerA,"select public.remove_member($1)",[member]);
  assert.equal((await root("select status from public.school_memberships where id=$1",[member])).rows[0].status,'removed');
});
test("student mutation RPCs do not disclose whether foreign student IDs exist",async()=>{
  for(const sql of ["select public.set_student_status($1,'suspended')","select public.update_student($1,'Updated',null,'Child','female','2018-01-01',null,null,null)"]){
    const denied=async id=>{let error;try{await auth(users.ownerA,sql,[id]);}catch(e){error=e;}assert.ok(error,"expected denial");return {code:error.code,message:error.message};};
    const foreign=await denied(studentB),missing=await denied(uid());
    assert.equal(foreign.code,'42501');assert.deepEqual(foreign,missing);
  }
  await auth(users.ownerA,"select public.update_student($1,'Updated',null,'Child','female','2018-01-01',null,null,null)",[student]);
  assert.equal((await root("select first_name from public.students where id=$1",[student])).rows[0].first_name,'Updated');
  await auth(users.ownerA,"select public.set_student_status($1,'suspended')",[student]);
  assert.equal((await root("select status from public.students where id=$1",[student])).rows[0].status,'suspended');
  await auth(users.ownerA,"select public.set_student_status($1,'active')",[student]);
});
test("report card RPC restricts student details to authorized school members and linked guardians",async()=>{
  const own=(await auth(users.ownerA,"select public.report_card($1,$2) card",[A,student])).rows[0].card;
  assert.equal(own.student.id,student);
  const parent=(await auth(users.parent,"select public.report_card($1,$2) card",[A,student])).rows[0].card;
  assert.equal(parent.student.id,student);
  await assert.rejects(auth(users.teacher,"select public.report_card($1,$2)",[B,studentB]),/permission denied/i);
  await assert.rejects(auth(users.parent,"select public.report_card($1,$2)",[B,studentB]),/permission denied/i);
});
test("revoking one child link hides its records and communications without hiding an active sibling",async()=>{
  const sibling=(await auth(users.ownerA,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Sibling','Child','female','2017-01-01') returning id",[A])).rows[0].id;
  await auth(users.ownerA,"insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[A,sibling,guardian]);
  for(const child of [student,sibling]) await auth(users.ownerA,"select public.send_message($1,$2,'Sibling check','Synthetic message','email')",[A,child]);
  const outboxes=(await root("select id,student_id from public.message_outbox where school_id=$1 and subject='Sibling check'",[A])).rows;
  const notifications=(await root("select n.id,m.student_id from public.notifications n join public.message_outbox m on m.school_id=n.school_id and m.id=n.message_outbox_id where n.school_id=$1 and n.title='Sibling check'",[A])).rows;
  assert.equal(outboxes.length,2); assert.equal(notifications.length,2);
  for(const row of outboxes) assert.equal((await auth(users.parent,"select id from public.message_outbox where id=$1",[row.id])).rowCount,1);
  for(const row of notifications) assert.equal((await auth(users.parent,"select id from public.notifications where id=$1",[row.id])).rowCount,1);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,false)",[student,guardian]);
  try {
    for(const child of [student,sibling]) assert.equal((await auth(users.parent,"select id from public.students where id=$1",[child])).rowCount,child===sibling?1:0);
    for(const row of outboxes) assert.equal((await auth(users.parent,"select id from public.message_outbox where id=$1",[row.id])).rowCount,row.student_id===sibling?1:0);
    for(const row of notifications) {
      assert.equal((await auth(users.parent,"select id from public.notifications where id=$1",[row.id])).rowCount,row.student_id===sibling?1:0);
      assert.equal((await auth(users.parent,"update public.notifications set read_at=now() where id=$1",[row.id])).rowCount,row.student_id===sibling?1:0);
    }
  } finally { await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,true)",[student,guardian]); }
  assert.equal((await auth(users.parent,"select id from public.students where id=$1",[student])).rowCount,1);
});
test("suspended membership cannot read or update a school notification",async()=>{
  const n=(await root("insert into public.notifications(school_id,user_id,kind,title,body) values($1,$2,'announcement','Test notice','Private school notice') returning id",[A,users.parent])).rows[0].id;
  assert.equal((await auth(users.parent,"select id from public.notifications where id=$1",[n])).rowCount,1);
  await auth(users.ownerA,"select public.send_message($1,$2,'Membership test','Private child message','email')",[A,student]);
  const outbox=(await root("select id from public.message_outbox where school_id=$1 and student_id=$2 and guardian_id=$3 order by created_at desc limit 1",[A,student,guardian])).rows[0].id;
  assert.equal((await auth(users.parent,"select id from public.message_outbox where id=$1",[outbox])).rowCount,1);
  await root("update public.school_memberships set status='suspended' where school_id=$1 and user_id=$2",[A,users.parent]);
  try {
    assert.equal((await auth(users.parent,"select id from public.notifications where id=$1",[n])).rowCount,0);
    assert.equal((await auth(users.parent,"update public.notifications set read_at=now() where id=$1",[n])).rowCount,0);
    assert.equal((await auth(users.parent,"select id from public.message_outbox where id=$1",[outbox])).rowCount,0);
  } finally { await root("update public.school_memberships set status='active' where school_id=$1 and user_id=$2",[A,users.parent]); }
});
test("suspended guardian cannot read a child message outbox record",async()=>{
  await auth(users.ownerA,"select public.send_message($1,$2,'Outbox test','Private child message','email')",[A,student]);
  const outbox=(await root("select id from public.message_outbox where school_id=$1 and student_id=$2 and guardian_id=$3 order by created_at desc limit 1",[A,student,guardian])).rows[0].id;
  assert.equal((await auth(users.parent,"select id from public.message_outbox where id=$1",[outbox])).rowCount,1);
  await root("update public.school_memberships set status='suspended' where school_id=$1 and user_id=$2",[A,users.parent]);
  try { assert.equal((await auth(users.parent,"select id from public.message_outbox where id=$1",[outbox])).rowCount,0); }
  finally { await root("update public.school_memberships set status='active' where school_id=$1 and user_id=$2",[A,users.parent]); }
});
test("announcement fan-out checks tenant and permission before creating notifications",async()=>{
  const before=(await root("select count(*)::int n from public.notifications where school_id=$1",[B])).rows[0].n;
  await assert.rejects(auth(users.teacher,"select public.notify_announcement($1,$2)",[B,announcementB]),/permission denied/i);
  const own=(await auth(users.ownerA,"insert into public.announcements(school_id,title,body,audience,status) values($1,'Notice A','Test notice','staff','published') returning id",[A])).rows[0].id;
  const ownBefore=(await root("select count(*)::int n from public.notifications where school_id=$1",[A])).rows[0].n;
  await assert.rejects(auth(users.parent,"select public.notify_announcement($1,$2)",[A,own]),/permission denied/i);
  assert.equal((await root("select count(*)::int n from public.notifications where school_id=$1",[A])).rows[0].n,ownBefore);
  assert.equal((await root("select count(*)::int n from public.notifications where school_id=$1",[B])).rows[0].n,before);
  assert.ok((await auth(users.ownerB,"select public.notify_announcement($1,$2) n",[B,announcementB])).rows[0].n>0);
});
test("platform checkout configuration is restricted to the order's own school and platform admins",async()=>{
  await root("update public.system_settings set value='on' where key='platform_payments_enabled'");
  const change=(await auth(users.platform,"select public.platform_change_plan($1,'standard','quarterly','Test upgrade') r",[B])).rows[0].r;
  const order=(await auth(users.ownerB,"select * from public.create_platform_checkout($1,$2,'Airtel')",[B,change.invoice_id])).rows[0];
  assert.ok((await auth(users.ownerB,"select public.platform_order_config($1) v",[order.order_id])).rows[0].v);
  assert.ok((await auth(users.platform,"select public.platform_order_config($1) v",[order.order_id])).rows[0].v);
  await root("insert into public.school_memberships(school_id,user_id) values($1,$2)",[B,users.parent]);
  assert.equal((await auth(users.parent,"select public.platform_order_config($1) v",[order.order_id])).rows[0].v,null);
  assert.equal((await auth(users.ownerA,"select public.platform_order_config($1) v",[order.order_id])).rows[0].v,null);
  assert.equal((await auth(users.ownerA,"select public.platform_order_config($1) v",['sub000000-unknown0'])).rows[0].v,null);
});
test("subscription check denies another school but permits own membership",async()=>{
  assert.ok((await auth(users.ownerA,"select public.check_school_subscription($1) s",[A])).rows[0].s);
  await assert.rejects(auth(users.ownerA,"select public.check_school_subscription($1)",[B]),/permission denied/i);
  for(const fn of ["my_plan","usage_counts"]) await assert.rejects(auth(users.ownerA,`select public.${fn}($1)`,[B]),/permission denied/i);
});
test("revoked guardian's queued SMS cannot be claimed by worker",async()=>{
  await auth(users.ownerA,"select public.send_message($1,$2,'Test message','Test body','sms')",[A,student]);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,false)",[student,guardian]);
  const claimed=(await sms("select * from public.claim_sms_outbox(100)")).rows;
  assert.equal(claimed.filter(x=>x.student_id===student&&x.guardian_id===guardian).length,0);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,true)",[student,guardian]);
});
test("revocation after claim prevents provider attempt authorization",async()=>{
  // Clean any prior test data regardless of test runner ordering.
  await root("update public.message_outbox set status='failed' where school_id=$1 and status='queued'",[A]);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,true)",[student,guardian]);
  await auth(users.ownerA,"select public.send_message($1,$2,'Second message','Second body','sms')",[A,student]);
  const item=(await sms("select * from public.claim_sms_outbox(100)")).rows.find(x=>x.student_id===student&&x.guardian_id===guardian);
  assert.ok(item);
  await auth(users.ownerA,"select public.set_student_guardian_active($1,$2,false)",[student,guardian]);
  assert.equal((await sms("select public.begin_sms_delivery($1,$2) ok",[item.id,item.claim_token])).rows[0].ok,false);
});

test("global job logs are not readable by ordinary tenants or anonymous callers",async()=>{
  const {rows}=await root("select c.relname,c.relrowsecurity rls,has_table_privilege('authenticated',c.oid,'select') readable,has_table_privilege('anon',c.oid,'select') anon_readable from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname='auto_invoice_runs'");
  assert.equal(rows[0].rls,true,"auto_invoice_runs must have row level security");
  assert.equal(rows[0].readable,false,"authenticated must not read cross-tenant job logs directly");
  assert.equal(rows[0].anon_readable,false);
});

test("anonymous callers cannot reach worker, settlement or financial definer functions",async()=>{
  const {rows}=await root(`select p.proname,has_function_privilege('anon',p.oid,'execute') anon_execute from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in('settle_verified_gateway_order','settle_verified_platform_order','run_auto_invoicing','run_auto_invoicing_tracked','run_reminder_generation','revenue_summary')`);
  assert.ok(rows.length>=5);
  assert.deepEqual(rows.filter(r=>r.anon_execute).map(r=>r.proname),[]);
  const {rows:[login]}=await root("select rolcanlogin,rolsuper from pg_roles where rolname='anon'");
  assert.deepEqual(login,{rolcanlogin:false,rolsuper:false});
});

test("a school owner cannot act as a platform administrator",async()=>{
  const deniedPlatform=async(sql,params=[])=>{let e;try{await auth(users.ownerA,sql,params);}catch(error){e=error;}assert.ok(e,`${sql} must be denied to a school owner`);assert.match(e.message,/Platform administrator access required/);};
  await deniedPlatform("select public.platform_overview()");
  await deniedPlatform("select * from public.platform_list_schools()");
  await deniedPlatform("select public.platform_school_detail($1)",[A]);
  await deniedPlatform("select public.platform_set_school_status($1,'suspended','synthetic escalation attempt')",[B]);
  await deniedPlatform("select public.write_platform_audit('probe',null,'probe')");
  assert.equal((await root("select status from public.schools where id=$1",[B])).rows[0].status,'active');
  // Positive: the platform administrator still works.
  assert.ok((await auth(users.platform,"select public.platform_list_schools()")).rowCount>=2);
  assert.equal((await auth(users.platform,"select public.platform_overview() o")).rows[0].o.schools_active>=2,true);
});

test("link and upload helper RPCs require the caller's own reservation or a permission",async()=>{
  const denied=async(sql,params)=>{let e;try{await auth(users.ownerA,sql,params);}catch(error){e=error;}assert.ok(e,"must be denied");return e;};
  const key=`uploads/${B}/${uid()}.pdf`;
  const foreignReservation=await denied("select public.reserve_file_upload($1,$2,'probe.pdf','application/pdf',10,$3,$4,null) id",[B,key,'0'.repeat(64),studentB]);
  assert.match(foreignReservation.message,/Permission denied/);
  const linkMissing=await denied("select public.link_portal_account($1,'guardian',$2,'orphan@test.local')",[B,uid()]);
  const otherReservation=(await root("select id from public.upload_reservations limit 1")).rows[0];
  if(otherReservation)assert.equal((await auth(users.ownerA,"select public.release_file_upload($1) r",[otherReservation.id])).rows[0].r,false,"only the reserving user may release");
  assert.match(linkMissing.message,/Permission denied/);
  // Positive: within their own school both helpers work for an owner.
  const key2=`uploads/${A}/${uid()}.pdf`;
  const own=(await auth(users.ownerA,"select public.reserve_file_upload($1,$2,'probe.pdf','application/pdf',10,$3,$4,null) id",[A,key2,'0'.repeat(64),student])).rows[0].id;
  assert.ok(own);
  assert.equal((await auth(users.ownerA,"select public.release_file_upload($1) r",[own])).rows[0].r,true);
});

test("a low-privilege member cannot create or record platform subscription payment orders",async()=>{
  const invoice=(await auth(users.platform,"select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+30,false,false,null) id",[A])).rows[0].id;
  await root("update public.school_subscriptions set plan_key='standard' where school_id=$1",[A]);
  const teacher=uid();await root("insert into auth.users(id,email) values($1,$2)",[teacher,`teacher.platform.${tag}@test.local`]);
  const teacherRole=(await root("select id from public.roles where school_id=$1 and key='teacher'",[A])).rows[0].id;
  const membership=(await auth(users.ownerA,"select public.add_school_member($1,$2,$3) id",[A,`teacher.platform.${tag}@test.local`,teacherRole])).rows[0].id;
  assert.ok(membership);
  const denied=async(sql,params)=>{let e;try{await auth(teacher,sql,params);}catch(error){e=error;}assert.ok(e,`${sql} must be denied to a teacher`);return e;};
  const checkout=await denied("select * from public.create_platform_checkout($1,$2,'Mpesa')",[A,invoice]);
  assert.match(checkout.message,/Permission denied/);
  assert.equal((await root("select count(*)::int n from public.platform_checkout_orders where school_id=$1",[A])).rows[0].n,0);
  const record=await denied("select public.record_platform_payment($1,$2,25000,'manual','SYNTH-1','idem-synthetic-teacher',null,null,null,null)",[A,invoice]);
  assert.match(record.message,/platform administrator/i);
  assert.equal((await root("select status from public.platform_subscription_invoices where id=$1",[invoice])).rows[0].status,'issued');
  // Positive control: the school owner (settings.manage) may create the checkout order.
  assert.equal((await auth(users.ownerA,"select * from public.create_platform_checkout($1,$2,'Mpesa')",[A,invoice])).rowCount,1);
});
