import "dotenv/config";
import pg from "pg";
import {assessRuntimeRole,REQUIRED_RUNTIME_MEMBERSHIPS,type RuntimeMembership,type RuntimeRoleSnapshot} from "./lib/runtime-role-readiness.mts";

const url=process.env.DATABASE_URL;
if(!url){console.error(JSON.stringify({ok:false,findings:[{code:"database_url_missing"}]}));process.exit(1);}
const client=new pg.Client({connectionString:url});
try{
 await client.connect();await client.query("begin read only");
 const row=(await client.query(`select r.rolname login,r.rolcanlogin,r.rolinherit,r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
  coalesce((select jsonb_agg(jsonb_build_object('role',p.rolname,'setRole',m.set_option,'inherit',m.inherit_option,'admin',m.admin_option) order by p.rolname)
   from pg_auth_members m join pg_roles p on p.oid=m.roleid where m.member=r.oid),'[]'::jsonb) memberships,
  array(select x.rolname::text from pg_roles x where x.rolname=any($1::text[]) order by x.rolname) available
  from pg_roles r where r.rolname=session_user`,[[...REQUIRED_RUNTIME_MEMBERSHIPS]])).rows[0];
 const snapshot:RuntimeRoleSnapshot={login:row?.login??null,canLogin:row?.rolcanlogin===true,inherit:row?.rolinherit===true,superuser:row?.rolsuper===true,createRole:row?.rolcreaterole===true,createDb:row?.rolcreatedb===true,replication:row?.rolreplication===true,bypassRls:row?.rolbypassrls===true,availableRoles:row?.available??[],memberships:(row?.memberships??[]) as RuntimeMembership[]};
 const findings=assessRuntimeRole(snapshot);const ok=findings.length===1&&findings[0].code==="ok";
 console.log(JSON.stringify({ok,loginVerified:Boolean(snapshot.login),findings}));await client.query("rollback");if(!ok)process.exitCode=1;
}catch{console.error(JSON.stringify({ok:false,findings:[{code:"runtime_preflight_unavailable"}]}));process.exitCode=1;}finally{await client.end().catch(()=>undefined);}
