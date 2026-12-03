export const REQUIRED_AUTH_MIGRATIONS=["20261202000001_better_auth_identity.sql","20261202000004_better_auth_rate_limits.sql","20261202000006_auth_role_isolation_and_totp_replay.sql","20261202000009_cleanup_dry_run_and_auth_diagnostics.sql","20261203000015_better_auth_schema_contract.sql","20261203000016_auth_role_function_isolation.sql","20261203000019_session_mfa_assurance.sql"] as const;
export type MigrationReadiness={ok:boolean;code:"ok"|"migration_ledger_missing"|"missing_migrations"|"migration_check_unavailable";missingMigrations?:string[]};
type Queryable={query:(text:string,params?:unknown[])=>Promise<{rows:Record<string,unknown>[]}>};
/** Migration-owner-only read probe. Runtime roles must never receive ledger access for health checks. */
export async function checkAuthMigrationReadiness(migrationDb:Queryable):Promise<MigrationReadiness>{
 try{
  const exists=(await migrationDb.query("select to_regclass('public.schema_migrations')::text as ledger")).rows[0]?.ledger;
  if(!exists)return{ok:false,code:"migration_ledger_missing"};
  const rows=(await migrationDb.query("select name from public.schema_migrations where name=any($1::text[])",[[...REQUIRED_AUTH_MIGRATIONS]])).rows as {name:string}[];
  const applied=new Set(rows.map(r=>r.name));const missing=REQUIRED_AUTH_MIGRATIONS.filter(name=>!applied.has(name));
  return missing.length?{ok:false,code:"missing_migrations",missingMigrations:[...missing]}:{ok:true,code:"ok"};
 }catch{return{ok:false,code:"migration_check_unavailable"};}
}
