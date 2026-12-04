import "dotenv/config";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after,before,describe,test} from "node:test";
import pg from "pg";
const c=new pg.Client({connectionString:process.env.DATABASE_URL}),tag=randomUUID().slice(0,8),U={};let school,code;
async function as(user,text,params=[]){await c.query("savepoint staff");try{await c.query("set local role authenticated");await c.query("select set_config('request.jwt.claim.sub',$1,true)",[user??""]);const result=await c.query(text,params);await c.query("release savepoint staff");return result;}catch(error){await c.query("rollback to savepoint staff");throw error;}finally{await c.query("reset role");await c.query("select set_config('request.jwt.claim.sub','',true)");}}
const denied=(promise,re)=>assert.rejects(promise,error=>re.test(error.message));
const request=(user,role="teacher")=>as(user,"select public.request_staff_registration($1,$2,$3,$4) id",[code,`Staff ${String(user).slice(0,5)}`,"+255700000001",role]);
before(async()=>{await c.connect();await c.query("begin");for(const name of ["owner","requester","rejected","boundary3","boundary300","admin","escalation","outsider"]){U[name]=randomUUID();await c.query("insert into auth.users(id,email) values($1,$2)",[U[name],`${name}-${tag}@test.local`]);}await c.query("update public.system_settings set value='on' where key='self_service_school_registration'");school=(await as(U.owner,"select public.register_school($1,$2,'primary') id",[`Staff School ${tag}`,`staff-${tag}`])).rows[0].id;code=(await as(U.owner,"select public.my_school_invite_code($1) c",[school])).rows[0].c;});
after(async()=>{await c.query("rollback");await c.end();});

describe("JOIN-001/STAFF-001 canonical staff onboarding",()=>{
 test("new schools receive a non-public unique staff invite code",()=>{assert.match(code,/^[A-F0-9]{12}$/);});
 test("staff-only role contract rejects parent and historical role aliases",async()=>{await denied(request(U.requester,"parent"),/Invalid staff role/);await denied(request(U.requester,"administrator"),/Invalid staff role/);});
 test("request creation is pending, UUID-returning, deduplicated and tenant-scoped",async()=>{
  const id=(await request(U.requester,"teacher")).rows[0].id;assert.match(id,/^[0-9a-f-]{36}$/);
  const own=await as(U.requester,"select status,requested_role from public.staff_registration_requests where id=$1",[id]);assert.deepEqual(own.rows,[{status:"pending",requested_role:"teacher"}]);
  assert.equal((await as(U.outsider,"select id from public.staff_registration_requests where id=$1",[id])).rowCount,0);
  await denied(request(U.requester,"teacher"),/already pending/i);
 });
 test("unauthorized review is denied and approval creates canonical membership and role",async()=>{
  const requestId=(await c.query("select id from public.staff_registration_requests where user_id=$1 and status='pending'",[U.requester])).rows[0].id;
  await denied(as(U.outsider,"select public.review_staff_registration($1,true,null)",[requestId]),/Permission denied/);
  await as(U.owner,"select public.review_staff_registration($1,true,null)",[requestId]);
  const membership=(await c.query(`select m.status,r.key from public.school_memberships m join public.membership_roles mr on mr.membership_id=m.id and mr.school_id=m.school_id join public.roles r on r.id=mr.role_id and r.school_id=mr.school_id where m.school_id=$1 and m.user_id=$2`,[school,U.requester])).rows;
  assert.deepEqual(membership,[{status:"active",key:"teacher"}]);
  assert.equal((await c.query("select count(*)::int n from public.audit_logs where school_id=$1 and action='staff_registration.approved' and entity_id=$2",[school,requestId])).rows[0].n,1);
  await denied(as(U.owner,"select public.review_staff_registration($1,true,null)",[requestId]),/already reviewed/);
  assert.equal((await c.query("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2",[school,U.requester])).rows[0].n,1);
  assert.equal((await as(U.requester,"select * from public.my_schools() where school_id=$1",[school])).rowCount,1);
  await denied(request(U.requester,"teacher"),/Already a member/);
 });
 test("rejection requires a reason, is final and creates no membership",async()=>{
  const requestId=(await request(U.rejected,"receptionist")).rows[0].id;
  await denied(as(U.owner,"select public.review_staff_registration($1,false,null)",[requestId]),/rejection reason/i);
  await as(U.owner,"select public.review_staff_registration($1,false,'Identity could not be verified')",[requestId]);
  await denied(as(U.owner,"select public.review_staff_registration($1,true,null)",[requestId]),/already reviewed/);
  assert.equal((await c.query("select count(*)::int n from public.school_memberships where school_id=$1 and user_id=$2",[school,U.rejected])).rows[0].n,0);
 });
 test("direct review enforces rejection reason boundaries",async()=>{
  const request3=(await request(U.boundary3,"teacher")).rows[0].id;
  for(const reason of [null,"","   ","a","ab", "x".repeat(301)])await denied(as(U.owner,"select public.review_staff_registration($1,false,$2)",[request3,reason]),/3 (?:and|to) 300 characters/i);
  await as(U.owner,"select public.review_staff_registration($1,false,$2)",[request3,"abc"]);
  const request300=(await request(U.boundary300,"teacher")).rows[0].id;
  await as(U.owner,"select public.review_staff_registration($1,false,$2)",[request300,"x".repeat(300)]);
  assert.deepEqual((await c.query("select length(rejection_reason) n from public.staff_registration_requests where id=any($1::uuid[]) order by length(rejection_reason)",[[request3,request300]])).rows,[{n:3},{n:300}]);
 });
 test("member managers cannot approve a role carrying permissions they lack",async()=>{
  const adminRole=(await c.query("select id from public.roles where school_id=$1 and key='school_admin'",[school])).rows[0].id;
  await as(U.owner,"select public.add_school_member($1,$2,$3)",[school,`${"admin"}-${tag}@test.local`,adminRole]);
  // A headmaster request can no longer be self-filed (cycle R8: an invite code
  // must not reserve an administrative role), so this control is exercised with
  // a routine role whose permissions the school_admin does not fully hold.
  const requestId=(await request(U.escalation,"accountant")).rows[0].id;
  await denied(as(U.admin,"select public.review_staff_registration($1,true,null)",[requestId]),/not allowed to assign/i);
  assert.equal((await c.query("select status from public.staff_registration_requests where id=$1",[requestId])).rows[0].status,"pending");
 });
});
