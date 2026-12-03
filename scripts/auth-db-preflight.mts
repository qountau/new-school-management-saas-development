import "dotenv/config";
import pg from "pg";
import {checkDatabaseTargets,databaseTarget} from "../src/lib/database-target";
import {REQUIRED_AUTH_COLUMNS,REQUIRED_AUTH_INDEXES,REQUIRED_AUTH_TABLES} from "../src/lib/auth-db-readiness";
import {checkAuthMigrationReadiness} from "./lib/auth-migration-readiness.mts";

const appUrl=process.env.DATABASE_URL?.trim();
const authUrl=process.env.AUTH_DATABASE_URL?.trim();
if(process.argv.includes("--print-target-fingerprint")){const source=process.env.DATABASE_URL_UNPOOLED?.trim()||appUrl;if(!source){console.error("TARGET FINGERPRINT FAILED: DATABASE_URL_UNPOOLED or DATABASE_URL is required.");process.exit(1);}console.log(databaseTarget(source).fingerprint);process.exit(0);}
if(!appUrl||!authUrl){console.error("AUTH PREFLIGHT FAILED: DATABASE_URL and AUTH_DATABASE_URL are required (values are never printed).");process.exit(1);}
const target=checkDatabaseTargets(appUrl,authUrl,process.env.DATABASE_TARGET_FINGERPRINT?.trim());
if(!target.ok){console.error(`AUTH PREFLIGHT FAILED: database target check ${target.code}. No connection details were printed.`);process.exit(1);}
const targetWarning=target.code==="expected_not_configured";
const migrationUrl=process.env.DATABASE_URL_UNPOOLED?.trim();
if(!migrationUrl){console.error("AUTH PREFLIGHT FAILED: DATABASE_URL_UNPOOLED is required for read-only migration-ledger verification.");process.exit(1);}
const migrationTarget=checkDatabaseTargets(appUrl,migrationUrl,process.env.DATABASE_TARGET_FINGERPRINT?.trim());
if(!migrationTarget.ok){console.error(`AUTH PREFLIGHT FAILED: migration database target check ${migrationTarget.code}. No connection details were printed.`);process.exit(1);}
const required=[...REQUIRED_AUTH_TABLES],columns=[...REQUIRED_AUTH_COLUMNS],indexes=[...REQUIRED_AUTH_INDEXES];
const app=new pg.Client({connectionString:appUrl});const auth=new pg.Client({connectionString:authUrl});const migration=new pg.Client({connectionString:migrationUrl});
try{
 await Promise.all([app.connect(),auth.connect(),migration.connect()]);
 const migrationState=await checkAuthMigrationReadiness(migration);
 const a=(await app.query("select current_database() db,session_user role")).rows[0];
 const b=(await auth.query(`select current_database() db,current_user role,
   exists(select 1 from pg_namespace where nspname='better_auth') schema_exists,
   has_schema_privilege(current_user,'better_auth','USAGE') schema_ok,
   array(select x from unnest($1::text[]) x where to_regclass(format('better_auth.%I',x)) is null order by x) missing,
   array(select x from unnest($2::text[]) x where not exists(select 1 from information_schema.columns c where c.table_schema='better_auth' and c.table_name=split_part(x,'.',1) and c.column_name=split_part(x,'.',2)) order by x) missing_columns,
   array(select x from unnest($3::text[]) x where to_regclass(format('better_auth.%I',x)) is null order by x) missing_indexes,
   (select coalesce(bool_and(case when to_regclass(format('better_auth.%I',x)) is null then false else has_table_privilege(current_user,to_regclass(format('better_auth.%I',x)),'SELECT,INSERT,UPDATE,DELETE') end),false) from unnest($1::text[]) x) privileges_ok,
   current_user=session_user direct_login,
   (select rolcanlogin and not rolsuper and not rolcreaterole and not rolcreatedb and not rolreplication and not rolbypassrls and not rolinherit from pg_roles where rolname=current_user) role_safe,
   (select count(*)::int from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname=current_user) membership_count`,[required,columns,indexes])).rows[0];
 const expected=process.env.AUTH_DB_ROLE?.trim()||"better_auth_runtime";
 const failures:string[]=[];
 if(!migrationState.ok)failures.push(`${migrationState.code}${migrationState.missingMigrations?.length?` (${migrationState.missingMigrations.length} required authentication migrations absent)`:""}`);
 if(a.db!==b.db)failures.push("application and authentication URLs target different database names");
 if(a.role===b.role)failures.push("application and authentication URLs use the same database login");
 if(b.role!==expected)failures.push("authentication connection uses an unexpected role");
 if(!b.direct_login)failures.push("authentication URL does not log in directly as the expected role");
 if(!b.role_safe)failures.push("authentication role has login/inheritance or administrative attributes outside the least-privilege contract");
 if(b.membership_count!==0)failures.push("authentication role is a member of another role");
 if(!b.schema_exists)failures.push("better_auth schema is missing");
 else if(!b.schema_ok)failures.push("authentication role cannot use the better_auth schema");
 if(b.missing.length)failures.push(`required Better Auth tables missing: ${b.missing.join(", ")}`);
 if(b.missing_columns.length)failures.push(`Better Auth schema columns missing: ${b.missing_columns.join(", ")}`);
 if(b.missing_indexes.length)failures.push(`Better Auth schema indexes missing: ${b.missing_indexes.join(", ")}`);
 if(!b.privileges_ok)failures.push("authentication role lacks required table privileges");
 if(failures.length){for(const f of failures)console.error(`AUTH PREFLIGHT FAILED: ${f}`);process.exitCode=1;}else if(targetWarning)console.log("AUTH PREFLIGHT PARTIAL: configured endpoint/database match and schema/role checks passed; provider project/branch is not independently verified until DATABASE_TARGET_FINGERPRINT is configured.");else console.log("AUTH PREFLIGHT PASSED: expected target fingerprint, database, role, schema/tables/columns and runtime privileges verified.");
}catch{console.error("AUTH PREFLIGHT FAILED: connection or readiness check failed; provider details were suppressed.");process.exitCode=1;}finally{await Promise.all([app.end().catch(()=>{}),auth.end().catch(()=>{}),migration.end().catch(()=>{})]);}
