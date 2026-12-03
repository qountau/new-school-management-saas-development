import "dotenv/config";
import assert from "node:assert/strict";
import {after,before,test} from "node:test";
import pg from "pg";

const url=process.env.RUNTIME_DATABASE_URL;
if(!url)throw new Error("RUNTIME_DATABASE_URL is required");
const c=new pg.Client({connectionString:url});
const denied=(promise,re=/permission denied|must be member/i)=>assert.rejects(promise,e=>re.test(e.message));
before(()=>c.connect());after(()=>c.end());

async function role(name,sql){await c.query("begin");try{await c.query(`set local role ${name}`);const r=await c.query(sql);await c.query("rollback");return r;}catch(e){await c.query("rollback");throw e;}}

test("runtime login is direct, nonprivileged, NOINHERIT and has only approved role memberships",async()=>{
 const me=(await c.query(`select current_user,session_user,r.rolsuper,r.rolinherit,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
   array(select parent.rolname from pg_auth_members m join pg_roles member on member.oid=m.member join pg_roles parent on parent.oid=m.roleid where member.rolname=current_user order by parent.rolname) memberships
   from pg_roles r where r.rolname=current_user`)).rows[0];
 assert.equal(me.current_user,me.session_user);assert.equal(me.current_user,"shuledesk_app_test");
 for(const key of ["rolsuper","rolinherit","rolcreaterole","rolcreatedb","rolreplication","rolbypassrls"])assert.equal(me[key],false,key);
 assert.deepEqual(me.memberships,["authenticated","maintenance_service","settlement_service"]);
});

test("runtime login can assume only documented application and worker roles",async()=>{
 for(const name of ["authenticated","maintenance_service","settlement_service"])assert.equal((await role(name,"select current_user role")).rows[0].role,name);
 await denied(c.query("set role better_auth_runtime"));await denied(c.query("set role postgres"));
});

test("NOINHERIT runtime login has no implicit auth or business table access",async()=>{
 await denied(c.query('select id from better_auth."user" limit 1'));
 await denied(c.query("select id from public.students limit 1"));
});

test("service roles expose narrow functions but not unrelated business tables",async()=>{
 assert.equal((await role("maintenance_service","select public.platform_automation_actor() is not null ok")).rows[0].ok,true);
 await denied(role("maintenance_service","select id from public.students limit 1"));
 assert.equal((await role("settlement_service","select public.platform_settlement_actor() is not null ok")).rows[0].ok,true);
 await denied(role("settlement_service",'select id from better_auth."user" limit 1'));
});
