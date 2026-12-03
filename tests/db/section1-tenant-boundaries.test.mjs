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
test("exam status RPC denies cross-school callers before revealing status or existence",async()=>{
  await assert.rejects(auth(users.teacher,"select public.set_exam_status($1,$2,'draft')",[B,examB]),/permission denied/i);
  await assert.rejects(auth(users.teacher,"select public.set_exam_status($1,$2,'draft')",[B,uid()]),/permission denied/i);
  await auth(users.ownerA,"select public.set_exam_status($1,$2,'pending')",[A,examA]);
  assert.equal((await root("select status from public.exams where id=$1",[examA])).rows[0].status,'pending');
});
test("report card RPC restricts student details to authorized school members and linked guardians",async()=>{
  const own=(await auth(users.ownerA,"select public.report_card($1,$2) card",[A,student])).rows[0].card;
  assert.equal(own.student.id,student);
  const parent=(await auth(users.parent,"select public.report_card($1,$2) card",[A,student])).rows[0].card;
  assert.equal(parent.student.id,student);
  await assert.rejects(auth(users.teacher,"select public.report_card($1,$2)",[B,studentB]),/permission denied/i);
  await assert.rejects(auth(users.parent,"select public.report_card($1,$2)",[B,studentB]),/permission denied/i);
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
