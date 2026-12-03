// Schema-only inventory from a disposable local database, never tenant data.
// Catalog capture is evidence for review, not a classification or safety verdict.
import pg from "pg";
import {writeFile} from "node:fs/promises";
const target=new URL(process.env.DATABASE_URL ?? "");
if(!["localhost","127.0.0.1","::1","[::1]"].includes(target.hostname)||!/^\/shuledesk_section1_/.test(target.pathname)) throw new Error("Requires a named local synthetic Section 1 database");
const client=new pg.Client({connectionString:target.toString()});
await client.connect();
try {
 const read=async sql=>(await client.query(sql)).rows;
 const snapshot={
  disclaimer:"Local synthetic PostgreSQL schema snapshot; unclassified and not a security verdict. Actual hosted Neon roles and ACLs are NOT VERIFIED. Use npm run verify:neon-runtime against a non-production Neon branch for that separate check.",
  server:(await read("select current_setting('server_version') version"))[0],
  relations:await read(`select n.nspname schema,c.relname name,c.relkind kind,pg_get_userbyid(c.relowner) owner,c.relrowsecurity rls_enabled,c.relforcerowsecurity force_rls,c.relacl::text[] acl,
   (select array_agg(a.attname order by a.attnum) from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped) columns,
   case when c.relkind in ('v','m') then pg_get_viewdef(c.oid,true) end view_definition
   from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth','better_auth','storage') and c.relkind in ('r','p','v','m','f') order by 1,2`),
  constraints:await read(`select n.nspname schema,c.relname relation,k.conname name,k.contype type,pg_get_constraintdef(k.oid,true) definition from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth','better_auth','storage') order by 1,2,3`),
  policies:await read(`select schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check from pg_policies where schemaname in ('public','auth','better_auth','storage') order by 1,2,3`),
  functions:await read(`select n.nspname schema,p.proname name,pg_get_function_identity_arguments(p.oid) arguments,pg_get_userbyid(p.proowner) owner,p.prosecdef security_definer,p.proacl::text[] acl,p.proconfig config,pg_get_functiondef(p.oid) definition from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','auth','better_auth','storage') and p.prokind in ('f','p') order by 1,2,3`),
  triggers:await read(`select n.nspname schema,c.relname relation,t.tgname name,pg_get_triggerdef(t.oid,true) definition from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth','better_auth','storage') and not t.tgisinternal order by 1,2,3`),
  roles:await read(`select rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls from pg_roles where rolname in ('authenticated','anon','shuledesk_app_test','better_auth_runtime','maintenance_service','settlement_service','sms_service') order by rolname`),
  memberships:await read(`select mbr.rolname member,prnt.rolname role,m.admin_option,m.inherit_option,m.set_option from pg_auth_members m join pg_roles mbr on mbr.oid=m.member join pg_roles prnt on prnt.oid=m.roleid where mbr.rolname in ('authenticated','anon','shuledesk_app_test','better_auth_runtime','maintenance_service','settlement_service','sms_service') order by 1,2`),
 };
 await writeFile("docs/audit-loop/SECTION-1-CATALOG.local.json",JSON.stringify(snapshot,null,2)+"\n");
 for(const [name,items] of Object.entries(snapshot))if(Array.isArray(items))console.log(`${name}: ${items.length}`);
} finally { await client.end(); }
