import type { Pool } from "pg";

export const AUTH_SCHEMA="better_auth" as const;
export const REQUIRED_AUTH_TABLES = ["user", "session", "account", "verification", "twoFactor", "rateLimit"] as const;
export const REQUIRED_AUTH_COLUMNS=["user.id","user.email","session.id","session.token","account.id","account.userId","verification.id","verification.identifier","twoFactor.id","twoFactor.userId","rateLimit.id","rateLimit.key"] as const;
export const REQUIRED_AUTH_INDEXES=["user_email_key","session_token_key","better_auth_account_provider_idx","better_auth_verification_identifier_idx","better_auth_two_factor_user_idx","better_auth_two_factor_secret_idx","rateLimit_id_pkey","better_auth_rate_limit_key_uq"] as const;
export const REQUIRED_AUTH_MIGRATIONS=["20261202000001_better_auth_identity.sql","20261202000004_better_auth_rate_limits.sql","20261202000006_auth_role_isolation_and_totp_replay.sql","20261202000009_cleanup_dry_run_and_auth_diagnostics.sql","20261203000015_better_auth_schema_contract.sql","20261203000016_auth_role_function_isolation.sql"] as const;
export type AuthReadinessCode = "ok" | "connection_failed" | "wrong_database" | "shared_runtime_role" | "missing_schema" | "missing_tables" | "schema_mismatch" | "missing_indexes" | "insufficient_privileges" | "wrong_login" | "indirect_role" | "excessive_privileges" | "role_membership";
export type AuthReadiness = { ok: boolean; code: AuthReadinessCode; missingTables?: string[];missingColumns?:string[];missingIndexes?:string[] };
export type MigrationReadiness={ok:boolean;code:"ok"|"migration_ledger_missing"|"missing_migrations"|"migration_check_unavailable";missingMigrations?:string[]};

type Queryable = Pick<Pool, "query">;
type Probe = { database_name:string; schema_exists:boolean;schema_ok:boolean; missing_tables:string[];missing_columns:string[];missing_indexes:string[]; privileges_ok:boolean; role_name:string;direct_login:boolean;role_safe:boolean;membership_count:number };

/** Probe Better Auth without changing schema and without returning connection details. */
export async function checkAuthDatabaseReadiness(appDb:Queryable,authDb:Queryable,expectedRole?:string):Promise<AuthReadiness>{
  try{
    const app=(await appDb.query<{database_name:string;role_name:string}>("select current_database() as database_name,session_user as role_name")).rows[0];
    const auth=(await authDb.query<Probe>(`select current_database() as database_name,
      exists(select 1 from pg_namespace where nspname=$3) as schema_exists,
      has_schema_privilege(current_user,$3,'USAGE') as schema_ok,
      array(select x from unnest($1::text[]) x where to_regclass(format('%I.%I',$3,x)) is null order by x) as missing_tables,
      array(select x from unnest($2::text[]) x where not exists(select 1 from information_schema.columns c where c.table_schema=$3 and c.table_name=split_part(x,'.',1) and c.column_name=split_part(x,'.',2)) order by x) as missing_columns,
      array(select x from unnest($4::text[]) x where to_regclass(format('%I.%I',$3,x)) is null order by x) as missing_indexes,
      (select coalesce(bool_and(case when to_regclass(format('%I.%I',$3,x)) is null then false else has_table_privilege(current_user,to_regclass(format('%I.%I',$3,x)),'SELECT,INSERT,UPDATE,DELETE') end),false) from unnest($1::text[]) x) as privileges_ok,
      current_user as role_name,current_user=session_user as direct_login,
      (select rolcanlogin and not rolsuper and not rolcreaterole and not rolcreatedb and not rolreplication and not rolbypassrls and not rolinherit from pg_roles where rolname=current_user) as role_safe,
      (select count(*)::int from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname=current_user) as membership_count`,[REQUIRED_AUTH_TABLES,REQUIRED_AUTH_COLUMNS,AUTH_SCHEMA,REQUIRED_AUTH_INDEXES])).rows[0];
    if(!app||!auth)return{ok:false,code:"connection_failed"};
    if(app.database_name!==auth.database_name)return{ok:false,code:"wrong_database"};
    if(app.role_name===auth.role_name)return{ok:false,code:"shared_runtime_role"};
    if(!auth.schema_exists)return{ok:false,code:"missing_schema"};
    if(!auth.schema_ok)return{ok:false,code:"insufficient_privileges"};
    if(auth.missing_tables.length)return{ok:false,code:"missing_tables",missingTables:auth.missing_tables};
    if(auth.missing_columns.length)return{ok:false,code:"schema_mismatch",missingColumns:auth.missing_columns};
    if(auth.missing_indexes.length)return{ok:false,code:"missing_indexes",missingIndexes:auth.missing_indexes};
    if(!auth.privileges_ok)return{ok:false,code:"insufficient_privileges"};
    if(expectedRole&&auth.role_name!==expectedRole)return{ok:false,code:"wrong_login"};
    if(!auth.direct_login)return{ok:false,code:"indirect_role"};
    if(!auth.role_safe)return{ok:false,code:"excessive_privileges"};
    if(auth.membership_count!==0)return{ok:false,code:"role_membership"};
    return{ok:true,code:"ok"};
  }catch{return{ok:false,code:"connection_failed"};}
}

/** Migration-owner-only read probe. Runtime roles must not be granted ledger access for health checks. */
export async function checkAuthMigrationReadiness(migrationDb:Queryable):Promise<MigrationReadiness>{
 try{
  const exists=(await migrationDb.query<{ledger:string|null}>("select to_regclass('public.schema_migrations')::text as ledger")).rows[0]?.ledger;
  if(!exists)return{ok:false,code:"migration_ledger_missing"};
  const rows=(await migrationDb.query<{name:string}>("select name from public.schema_migrations where name=any($1::text[])",[REQUIRED_AUTH_MIGRATIONS])).rows;
  const applied=new Set(rows.map(r=>r.name));const missing=REQUIRED_AUTH_MIGRATIONS.filter(name=>!applied.has(name));
  return missing.length?{ok:false,code:"missing_migrations",missingMigrations:[...missing]}:{ok:true,code:"ok"};
 }catch{return{ok:false,code:"migration_check_unavailable"};}
}

export function publicReadiness(readiness:AuthReadiness){return readiness.ok?{status:"ok" as const}:{status:"error" as const,code:readiness.code};}
