import "dotenv/config";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after,before,describe,test} from "node:test";
import pg from "pg";
const c=new pg.Client({connectionString:process.env.DATABASE_URL}),tag=randomUUID().slice(0,8),ordinary=randomUUID(),platform=randomUUID();
async function as(user,text,params=[]){await c.query("savepoint onb");try{await c.query("set local role authenticated");await c.query("select set_config('request.jwt.claim.sub',$1,true)",[user??""]);const result=await c.query(text,params);await c.query("release savepoint onb");return result;}catch(error){await c.query("rollback to savepoint onb");throw error;}finally{await c.query("reset role");await c.query("select set_config('request.jwt.claim.sub','',true)");}}
const denied=(promise,re)=>assert.rejects(promise,error=>re.test(error.message));
const register=(user,slug)=>as(user,"select public.register_school($1,$2,'primary') id",[`School ${slug}`,slug]);
before(async()=>{await c.connect();await c.query("begin");await c.query("insert into auth.users(id,email) values($1,$2),($3,$4)",[ordinary,`ordinary-${tag}@test.local`,platform,`platform-${tag}@test.local`]);await c.query("insert into public.platform_admins(user_id,note) values($1,'onboarding policy test')",[platform]);});
after(async()=>{await c.query("rollback");await c.end();});

describe("ONB-001 authoritative provisioning policy",()=>{
 test("unauthenticated direct invocation is denied",async()=>{await denied(register(null,`anon-${tag}`),/Authentication required/);});
 test("ordinary direct invocation fails closed for off, invalid and missing settings",async()=>{
  for(const value of ["off","invalid"]){await c.query("insert into public.system_settings(key,value) values('self_service_school_registration',$1) on conflict(key) do update set value=excluded.value",[value]);await denied(register(ordinary,`${value}-${tag}`),/created by the ShuleDesk team/);}
  await c.query("delete from public.system_settings where key='self_service_school_registration'");await denied(register(ordinary,`missing-${tag}`),/created by the ShuleDesk team/);
  assert.equal(Number((await c.query("select count(*) n from public.schools where created_by=$1",[ordinary])).rows[0].n),0);
 });
 test("platform administrator remains authorized when self-service is invalid",async()=>{
  await c.query("insert into public.system_settings(key,value) values('self_service_school_registration','invalid') on conflict(key) do update set value=excluded.value");
  const id=(await register(platform,`platform-${tag}`)).rows[0].id;assert.ok(id);
 });
 test("explicit enablement atomically creates the complete school boundary",async()=>{
  await c.query("update public.system_settings set value='on' where key='self_service_school_registration'");const id=(await register(ordinary,`ordinary-1-${tag}`)).rows[0].id;
  const counts=(await c.query(`select
   (select count(*)::int from public.school_settings where school_id=$1) settings,
   (select count(*)::int from public.campuses where school_id=$1 and is_main) campuses,
   (select count(*)::int from public.roles where school_id=$1) roles,
   (select count(*)::int from public.school_memberships where school_id=$1 and user_id=$2 and status='active') memberships,
   (select count(*)::int from public.membership_roles mr join public.roles r on r.id=mr.role_id where mr.school_id=$1 and r.key='school_owner') owner_roles,
   (select count(*)::int from public.audit_logs where school_id=$1 and action='school.registered') audits`,[id,ordinary])).rows[0];
  assert.deepEqual(counts,{settings:1,campuses:1,roles:9,memberships:1,owner_roles:1,audits:1});
 });
 test("five-school abuse limit remains effective",async()=>{
  for(let i=2;i<=5;i++)await register(ordinary,`ordinary-${i}-${tag}`);
  await denied(register(ordinary,`ordinary-6-${tag}`),/registration limit reached/i);
  assert.equal(Number((await c.query("select count(*) n from public.schools where created_by=$1",[ordinary])).rows[0].n),5);
 });
});
