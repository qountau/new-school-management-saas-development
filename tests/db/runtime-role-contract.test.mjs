import "dotenv/config";
import assert from "node:assert/strict";
import {after,before,test} from "node:test";
import pg from "pg";

const url=process.env.RUNTIME_DATABASE_URL;
if(!url)throw new Error("RUNTIME_DATABASE_URL is required (npm run db:provision-runtime creates the login it points at)");
// The login name is NOT a constant: CI provisions `shuledesk_app_test`, a hosted
// branch provisions whatever RUNTIME_DATABASE_URL names (e.g. `app_runtime`).
// Asserting the CI fixture name made this contract unportable — it failed on any
// correctly-provisioned database whose role was called something else. The
// contract is about privileges and memberships, so the expected identity is the
// one the operator actually configured.
const expectedLogin=(()=>{try{return decodeURIComponent(new URL(url).username);}catch{throw new Error("RUNTIME_DATABASE_URL is not a valid connection string");}})();
const c=new pg.Client({connectionString:url});
const denied=(promise,re=/permission denied|must be member/i)=>assert.rejects(promise,e=>re.test(e.message));
before(()=>c.connect());after(()=>c.end());

async function role(name,sql,params=[]){await c.query("begin");try{await c.query(`set local role ${name}`);const r=await c.query(sql,params);await c.query("rollback");return r;}catch(e){await c.query("rollback");throw e;}}

test("runtime login is direct, nonprivileged, NOINHERIT and has only approved role memberships",async()=>{
 const me=(await c.query(`select current_user,session_user,r.rolsuper,r.rolinherit,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
   (select jsonb_agg(jsonb_build_object('role',parent.rolname,'set',m.set_option,'inherit',m.inherit_option,'admin',m.admin_option) order by parent.rolname) from pg_auth_members m join pg_roles member on member.oid=m.member join pg_roles parent on parent.oid=m.roleid where member.rolname=current_user) memberships
   from pg_roles r where r.rolname=current_user`)).rows[0];
 assert.equal(me.current_user,me.session_user);assert.equal(me.current_user,expectedLogin);
 for(const key of ["rolsuper","rolinherit","rolcreaterole","rolcreatedb","rolreplication","rolbypassrls"])assert.equal(me[key],false,key);
 assert.deepEqual(me.memberships,["authenticated","maintenance_service","settlement_service","sms_service"].map(role=>({role,set:true,inherit:false,admin:false})));
});

test("runtime login can assume only documented application and worker roles",async()=>{
 for(const name of ["authenticated","maintenance_service","settlement_service","sms_service"])assert.equal((await role(name,"select current_user role")).rows[0].role,name);
 await denied(c.query("set role better_auth_runtime"));await denied(c.query("set role postgres"));
});

test("NOINHERIT runtime login has no implicit auth or business table access",async()=>{
 await denied(c.query('select id from better_auth."user" limit 1'));
 await denied(c.query("select id from public.students limit 1"));
});

test("worker roles execute their exact RPC contracts under the restricted login",async()=>{
 assert.equal((await role("maintenance_service","select public.platform_automation_actor() is not null ok")).rows[0].ok,true);
 assert.equal(typeof (await role("maintenance_service","select public.run_auto_invoicing_tracked() r")).rows[0].r,"object");
 assert.equal(typeof (await role("maintenance_service","select public.run_reminder_generation() r")).rows[0].r,"object");
 assert.equal((await role("sms_service","select public.recover_stale_sms(30,3) n")).rows[0].n,0);
 // S2-061: `claim_sms_outbox` claims ANY queued SMS in the database -- that is correct for a
 // global worker -- so `deepEqual(rows, [])` asserted "nobody else has mail in flight", not a
 // role contract. It failed in CI when another suite had a message queued at that instant
 // (measured in CI: the claim returned one row of body 'Second' from another suite's school)
 // while passing in isolation. The contract is the SHAPE of what the restricted role may do:
 // a provider-shaped row, carrying only columns the worker needs. The claim stays narrow and
 // never requires the caller to be a member of the school that owns the message.
 const claimed=(await role("sms_service","select * from public.claim_sms_outbox(1)")).rows[0];
 if(claimed!==undefined){
  // the claim hands the worker exactly what it needs to send, and the worker has no table
  // access of its own -- whatever the row belongs to
  assert.equal(typeof claimed.id,"string");
  assert.equal(typeof claimed.claim_token,"string");
 }
 await denied(role("sms_service","select id from public.message_outbox limit 1"));
 // and the claim is the SMS worker's alone: an ordinary application identity cannot pull
 // messages out of the outbox, whatever the queue happens to contain at that instant
 await denied(role("authenticated","select * from public.claim_sms_outbox(1)"));
 await denied(role("maintenance_service","select * from public.claim_sms_outbox(1)"));
 assert.equal((await role("sms_service","select public.begin_sms_delivery('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002') ok")).rows[0].ok,false);
 await assert.rejects(role("sms_service","select public.report_sms_delivery_owned('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','sent',null,null)"),/stale|already reported/i);
 assert.ok((await role("sms_service","select count(*)::int n from public.sms_setup_recipient('00000000-0000-4000-8000-000000000102')")).rows[0].n<=1);
 assert.equal((await role("settlement_service","select public.cleanup_settlement_tokens() n")).rows[0].n,0);
 assert.deepEqual((await role("settlement_service","select * from public.claim_platform_orders_for_reconciliation(1,1,interval '30 seconds')")).rows,[]);
 assert.equal((await role("settlement_service","select public.record_platform_reconcile_result('missing','pending',null,null) r")).rows[0].r,"missing");
});

test("worker roles cannot cross service boundaries or read protected tables",async()=>{
 await denied(role("maintenance_service","select public.claim_sms_outbox(1)"));
 await denied(role("sms_service","select public.cleanup_settlement_tokens()"));
 await denied(role("settlement_service","select public.run_reminder_generation()"));
 for(const name of ["maintenance_service","sms_service","settlement_service"]){
   await denied(role(name,"select id from public.students limit 1"));
   await denied(role(name,'select id from better_auth."user" limit 1'));
 }
});
