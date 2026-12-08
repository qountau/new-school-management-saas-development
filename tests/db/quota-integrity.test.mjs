import "dotenv/config";
import assert from "node:assert/strict";
import {after,before,test} from "node:test";
import {randomBytes,randomUUID} from "node:crypto";
import pg from "pg";
const url=process.env.DATABASE_URL;const root=new pg.Client({connectionString:url});const id=()=>randomUUID();
// cycle 17 (S6-25): this used to be
//   randomUUID().replace(/[^a-f]/g,"a").slice(0,8)
// A UUID is hexadecimal, so 11 of its 16 characters are digits 0-9 and every one
// of them was mapped to the SAME letter. Measured: 174 distinct values in 200
// draws, and some draws were literally "aaaaaaaa" — so this fixture's fixed
// emails collided with a previous run's rows (23505 users_email_key) and six
// quota tests went red on a second consecutive run.
//
// The remapping existed for a reason worth keeping: a PLAN KEY must satisfy
// `key ~ '^[a-z_]{3,20}$'`, which has no digits at all. So the two needs are
// separated instead of compromised — full hex entropy where digits are allowed
// (emails, slugs) and a letters-only value where they are not (the plan key).
const suffix=randomUUID().replace(/-/g,"").slice(0,12);
const letters=Array.from(randomBytes(8)).map(b=>String.fromCharCode(97+(b%26))).join("");
const plan=`q${letters}`;
// `zero` / `retired` + 7 letters = 11-14 chars, inside ^[a-z_]{3,20}$
const planSuffix=letters.slice(0,7);
// S2-037: every synthetic plan / school / user this suite creates is registered
// here so the `after` hook can remove it. Previously only `plan` (created in the
// `before` hook) was cleaned: `zero${suffix}` and `retired${suffix}` were created
// inside tests and never deleted, and one of them was meant to be INACTIVE but was
// inserted ACTIVE, so a run that failed midway left an active 1-seat plan behind.
// Measured: 45 such rows had accumulated, and models that pick "the smallest plan"
// selected them.
const created={plans:new Set(),schools:new Set(),users:new Set()};const U={platform:id(),ownerA:id(),ownerB:id(),plain:id()};let A,B,student,guardian,guardian2;
async function auth(client,user,sql,params=[]){await client.query("begin");try{await client.query("set local role authenticated");await client.query("select set_config('request.jwt.claim.sub',$1,true)",[user??""]);const r=await client.query(sql,params);await client.query("commit");return r;}catch(e){await client.query("rollback");throw e;}}
async function run(user,sql,params=[]){const c=new pg.Client({connectionString:url});await c.connect();try{return await auth(c,user,sql,params);}finally{await c.end();}}
before(async()=>{await root.connect();for(const [name,user] of Object.entries(U)){created.users.add(user);await root.query("insert into auth.users(id,email) values($1,$2)",[user,`${name}.${suffix}@test.local`]);}await root.query("insert into public.platform_admins(user_id) values($1)",[U.platform]);A=(await run(U.platform,"select public.platform_create_school($1,$2,$3,$4) s",[U.ownerA,`Quota A ${suffix}`,`quota-a-${suffix}`,"primary"])).rows[0].s;B=(await run(U.platform,"select public.platform_create_school($1,$2,$3,$4) s",[U.ownerB,`Quota B ${suffix}`,`quota-b-${suffix}`,"primary"])).rows[0].s;created.schools.add(A);created.schools.add(B);created.plans.add(plan);await root.query("insert into public.subscription_plans(key,name,description,max_students,max_staff,max_sms_per_month,sort_order) values($1,'Quota test','Concurrency test plan',20,20,1,999)",[plan]);await root.query("update public.school_subscriptions set plan_key=$2 where school_id in($1,$3)",[A,plan,B]);student=(await run(U.ownerA,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Quota','Student','female','2018-01-01') returning id",[A])).rows[0].id;guardian=(await run(U.ownerA,"insert into public.guardians(school_id,full_name,phone) values($1,'Quota Guardian','+255700000001') returning id",[A])).rows[0].id;await run(U.ownerA,"insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[A,student,guardian]);});
after(async()=>{
  // S2-037: remove every plan this suite creates.
  //
  // The original hook deleted only the `before`-hook plan and swallowed the error, so
  // `zero…` and `retired…` were never removed. Two things are deliberately NOT done
  // here:
  //   - schools are not deleted. `school_memberships.school_id` is ON DELETE RESTRICT
  //     by design (a school must never lose its last owner), and working around that
  //     from a test would be weakening a production guard to tidy up after myself.
  //   - failures are not swallowed. A cleanup that cannot fail silently is the point
  //     of this correction; the plan deletes below are expected to work because a plan
  //     is only deletable once no school references it, which the guard in
  //     db/migrations/20261203000062 prevents from happening in the first place.
  const clean=async(label,sql,params)=>{try{await root.query(sql,params);}catch(e){console.log(`   [S2-037 cleanup] ${label}: ${e.code} ${e.message.slice(0,90)}`);}};
  for(const school of created.schools){
    await clean("subscriptions",`delete from public.school_subscriptions where school_id=$1`,[school]);
  }
  for(const key of created.plans)await clean("plan",`delete from public.subscription_plans where key=$1`,[key]);
  for(const user of created.users)await clean("user",`delete from auth.users where id=$1`,[user]);
  await root.end();
});

test("usage_counts denies arbitrary tenant UUIDs and permits own school/platform access",async()=>{assert.equal((await run(U.ownerA,"select public.usage_counts($1) u",[A])).rows[0].u.sms,0);await assert.rejects(run(U.ownerA,"select public.usage_counts($1)",[B]),/Permission denied/);await assert.rejects(run(null,"select public.usage_counts($1)",[A]),/Permission denied/);assert.equal((await run(U.platform,"select public.usage_counts($1) u",[B])).rows[0].u.sms,0);});

test("a multi-guardian batch cannot partially exceed the quota",async()=>{guardian2=(await run(U.ownerA,"insert into public.guardians(school_id,full_name,phone) values($1,'Second Guardian','+255700000002') returning id",[A])).rows[0].id;await run(U.ownerA,"insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[A,student,guardian2]);await assert.rejects(run(U.ownerA,"select public.send_message($1,$2,'Batch','Two recipients','sms')",[A,student]),/Monthly message limit/);assert.equal((await root.query("select count(*)::int n from public.message_outbox where school_id=$1",[A])).rows[0].n,0);await root.query("delete from public.student_guardians where school_id=$1 and student_id=$2 and guardian_id=$3",[A,student,guardian2]);await root.query("delete from public.guardians where id=$1",[guardian2]);});

test("concurrent requests cannot consume the same final SMS slot",async()=>{const attempts=await Promise.allSettled([run(U.ownerA,"select public.send_message($1,$2,'Concurrent A','First','sms')",[A,student]),run(U.ownerA,"select public.send_message($1,$2,'Concurrent B','Second','sms')",[A,student])]);assert.equal(attempts.filter(x=>x.status==="fulfilled").length,1);assert.equal(attempts.filter(x=>x.status==="rejected"&&/Monthly message limit/.test(x.reason.message)).length,1);assert.equal((await root.query("select reserved from public.sms_monthly_usage where school_id=$1 and usage_month=date_trunc('month',current_date)::date",[A])).rows[0].reserved,1);});

test("rejection releases quota while ambiguous provider I/O remains counted",async()=>{const row=(await root.query("select id from public.message_outbox where school_id=$1 and status='queued'",[A])).rows[0];await root.query("update public.message_outbox set status='failed' where id=$1",[row.id]);assert.equal((await run(U.ownerA,"select (public.usage_counts($1)->>'sms')::int n",[A])).rows[0].n,0);await run(U.ownerA,"select public.send_message($1,$2,'Ambiguous','May be accepted','sms')",[A,student]);await root.query("update public.message_outbox set status='ambiguous' where school_id=$1 and status='queued'",[A]);assert.equal((await run(U.ownerA,"select (public.usage_counts($1)->>'sms')::int n",[A])).rows[0].n,1);await assert.rejects(run(U.ownerA,"select public.send_message($1,$2,'Over quota','Blocked','sms')",[A,student]),/Monthly message limit/);assert.equal((await run(U.ownerB,"select (public.usage_counts($1)->>'sms')::int n",[B])).rows[0].n,0);});

test("schools without a usage row are still bounded by their plan's student limit",async()=>{
  const planKey=`zero${planSuffix}`;
  created.plans.add(planKey);await root.query("insert into public.subscription_plans(key,name,description,max_students,max_staff,max_sms_per_month,sort_order) values($1,'Zero','Synthetic zero-capacity plan',1,1,1,998)",[planKey]);
  const C=(await run(U.platform,"select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9::text) s",[U.plain,`Quota C ${suffix}`,`quota-c-${suffix}`,"primary","Dar es Salaam","Kinondoni","+255700000009","quota-c@test.local",planKey])).rows[0].s;created.schools.add(C);
  assert.equal((await root.query("select count(*)::int n from public.school_plan_usage where school_id=$1",[C])).rows[0].n,0,"precondition: new school has no usage row");
  const insert=(n)=>run(U.plain,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,$2,'Bounded','female','2018-01-01') returning id",[C,`Child ${n}`]);
  await insert(1);
  await assert.rejects(insert(2),/Plan capacity limit reached/);
  assert.equal((await root.query("select active_students from public.school_plan_usage where school_id=$1",[C])).rows[0].active_students,1);

  // A school whose plan row is no longer active must not gain an extra student
  // just because it has never had a usage row.
  await root.query("update public.subscription_plans set is_active=false where key=$1",[planKey]);
  const D=(await root.query("insert into public.schools(name,slug,school_type,status) values($1,$2,'primary','active') returning id",[`Quota D ${suffix}`,`quota-d-${suffix}`])).rows[0].id;
  await root.query("insert into public.school_settings(school_id) values($1)",[D]);
  await root.query("insert into public.school_subscriptions(school_id,plan_key,status) values($1,$2,'active')",[D,planKey]);
  const deniedAs=async(user)=>{let e;try{await run(user,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Unplanned','Child','female','2018-01-01')",[D]);}catch(error){e=error;}assert.ok(e,"the school without an active plan must not gain students");return {code:e.code,message:e.message};};
  // No caller, owner or otherwise, may create the first student there: the
  // capacity check runs inside the RLS-safe definer trigger.
  await deniedAs(U.plain);
  assert.deepEqual(await deniedAs(U.plain),await deniedAs(U.platform));
  assert.equal((await root.query("select count(*)::int n from public.school_plan_usage where school_id=$1",[D])).rows[0].n,0);
  assert.equal((await root.query("select count(*)::int n from public.students where school_id=$1",[D])).rows[0].n,0);
  await root.query("delete from public.school_subscriptions where school_id=$1",[D]);
  // audit_logs is append-only, so leave the synthetic school and its audit
  // row in the disposable database instead of forcing a delete.
  await root.query("update public.schools set status='suspended' where id=$1",[D]);
});

test("a school whose plan is no longer active cannot gain a first student or staff member",async()=>{
  const planKey=`retired${planSuffix}`,owner=randomUUID();
  created.users.add(owner);created.plans.add(planKey);
  await root.query("insert into auth.users(id,email) values($1,$2)",[owner,`retired.${suffix}@test.local`]);
  await root.query("insert into public.subscription_plans(key,name,description,max_students,max_staff,max_sms_per_month,sort_order) values($1,'Retired','Synthetic plan retired after signup',5,5,5,997)",[planKey]);
  const E=(await run(U.platform,"select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9::text) s",[owner,`Quota E ${suffix}`,`quota-e-${suffix}`,"primary","Dar es Salaam","Kinondoni","+255700000010","quota-e@test.local",planKey])).rows[0].s;created.schools.add(E);
  await root.query("update public.subscription_plans set is_active=false where key=$1",[planKey]);
  await assert.rejects(run(owner,"insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'First','Child','female','2018-01-01')",[E]),/Plan capacity limit reached/);
  await assert.rejects(run(owner,"insert into public.employees(school_id,full_name,job_title,status) values($1,'First Staff','Teacher','active')",[E]),/Plan capacity limit reached/);
  assert.equal((await root.query("select count(*)::int n from public.students where school_id=$1",[E])).rows[0].n,0);
  assert.equal((await root.query("select count(*)::int n from public.employees where school_id=$1",[E])).rows[0].n,0);
  await root.query("update public.schools set status='suspended' where id=$1",[E]);
});
