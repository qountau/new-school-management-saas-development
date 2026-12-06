// Forward-only PostgreSQL migration runner for a direct/unpooled owner connection.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const FILE_NAME = /^\d{14}_[a-z0-9_]+\.sql$/;
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function validateMigrationFiles(files) {
  const seen = new Map();
  for (const file of files) {
    if (!FILE_NAME.test(file)) throw new Error(`Invalid migration file name "${file}": expected <14-digit version>_<lower_snake_case>.sql`);
    const version = file.slice(0,14);
    if (seen.has(version)) throw new Error(`Duplicate migration version ${version}: "${seen.get(version)}" and "${file}".`);
    seen.set(version,file);
  }
  return files;
}

export function validateDirectMigrationUrl(databaseUrl) {
  const url = new URL(databaseUrl);
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error("Migration URL must use PostgreSQL");
  if (/-pooler\./i.test(url.hostname) || /pooler/i.test(url.searchParams.get("options") ?? "")) {
    throw new Error("Refusing pooled migration URL; use Neon's direct DATABASE_URL_UNPOOLED");
  }
  return url;
}

/**
 * Section 3 F2: the ONLY roles that may run schema DDL.
 *
 * The previous check was a deny-list of five role names, so every other login - a
 * per-developer account, a CI service account, a database owner that is not a
 * superuser - was treated as an authorized schema owner.
 *
 * MEASURED, disposable cluster, login `migration_operator`
 * (nosuperuser, nocreaterole): the old guard passed, 39 of 131 migrations committed,
 * and the run then died on `permission denied to grant role "settlement_service"`
 * (42501), leaving a half-migrated database that the next run silently resumes from.
 *
 * The rule is now an allow-list on role ATTRIBUTES, which is what running migrations
 * actually requires. Migrations create roles (settlement_service, maintenance_service,
 * sms_service) and then `grant settlement_service to <migration login>`, and a role
 * can only grant a role it holds WITH ADMIN OPTION. Measured on PostgreSQL 16.16:
 *   SUPERUSER                            -> passes
 *   CREATEROLE only, createrole_self_grant DEFAULT
 *                                        -> 42501 at file 40/131 (self-grant does not
 *                                           cover roles that already exist)
 *   CREATEROLE only, createrole_self_grant='set'
 *                                        -> still 42501 at the same file, because the
 *                                           worker roles are cluster-wide and already
 *                                           owned by another role
 * so CREATEROLE alone is NOT sufficient and must not be accepted.
 *
 * The worker and application roles are refused by name as well: they exist on the
 * cluster and a misconfiguration that gave one of them SUPERUSER must still not let
 * the web application run DDL.
 */
export const MIGRATION_DENIED = Object.freeze([
  "anon",
  "authenticated",
  "better_auth_runtime",
  "maintenance_service",
  "settlement_service",
  "sms_service",
  "service_role",
  "app_runtime",
]);

/** Backwards-compatible name. */
export const MIGRATION_OWNER_DENIED = MIGRATION_DENIED;

/**
 * @param {{rolname: string, rolsuper: boolean, rolcreaterole: boolean}} role
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function migrationOwnerGate(role) {
  const name = String(role?.rolname ?? "");
  if (!name) return { ok: false, reason: "could not determine the connection role" };
  if (MIGRATION_DENIED.includes(name)) {
    return { ok: false, reason: `role ${name} is an application or worker role, never a migration owner` };
  }
  if (role.rolsuper === true) return { ok: true };
  return {
    ok: false,
    reason:
      `role ${name} is not SUPERUSER, so it cannot complete the migration plan ` +
      `(the migrations create the worker roles and grant them to the migration role). ` +
      (role.rolcreaterole === true
        ? `CREATEROLE is not enough: measured on a disposable cluster, a CREATEROLE-only owner failed at ` +
          `file 40/131 with 42501 on "grant role settlement_service". `
        : `It has neither SUPERUSER nor CREATEROLE. `) +
      `Run migrations as the database owner (the role that owns the public schema and the worker roles).`,
  };
}

export async function runLocalMigrations(databaseUrl,root=process.cwd(),log=console.log) {
  validateDirectMigrationUrl(databaseUrl);
  const dir=join(root,"db/migrations");
  const files=validateMigrationFiles(readdirSync(dir).filter((f)=>f.endsWith(".sql")).sort());
  const client=new pg.Client({connectionString:databaseUrl,application_name:"shuledesk-migrations"});
  await client.connect();
  let locked=false;
  let catalogLocked=false;
  // CLUSTER-WIDE serialisation for migrations that write SHARED catalog rows.
  //
  // `alter role`, `grant ... to <role>` and friends write the cluster-wide pg_authid /
  // pg_shdepend catalogs, not a per-database object. Two migration runs against DIFFERENT
  // databases of one cluster therefore race on the same catalog row, and one dies with
  // "tuple concurrently updated". Measured: 20261203000045 (an applied migration) does it,
  // reproduced between two freshly created databases on one cluster.
  //
  // The per-database advisory lock below cannot serialise those runs: an advisory lock
  // belongs to a database's lock space, so two sessions in different databases can hold
  // the same key simultaneously. Taking the lock in the MAINTENANCE database instead puts
  // every run, whatever database it targets, into one shared lock space.
  //
  // This is a property of concurrent runs rather than of any single migration, so it is
  // fixed here instead of by editing already-applied migrations.
  let catalogClient=null;
  const maintenanceUrl=new URL(databaseUrl);
  if (maintenanceUrl.pathname.replace(/^\//,"") !== "postgres") {
    maintenanceUrl.pathname="/postgres";
    catalogClient=new pg.Client({connectionString:maintenanceUrl.toString(),application_name:"shuledesk-migrations-catalog-lock"});
    try {
      await catalogClient.connect();
      await catalogClient.query("select pg_advisory_lock(727002)");
      catalogLocked=true;
    } catch {
      // No maintenance database reachable (or not permitted): fall back to the
      // per-database path, which still serialises runs within one database.
      await catalogClient.end().catch(()=>undefined);
      catalogClient=null; catalogLocked=false;
    }
  }
  try {
    const preflight=(await client.query(
      `select current_user as rolname, r.rolsuper, r.rolcreaterole,
              current_setting('transaction_read_only') as read_only
         from pg_roles r where r.rolname = current_user`)).rows[0];
    if (!preflight) throw new Error("Could not resolve the migration connection role");
    if (preflight.read_only!=="off") throw new Error("Migration connection is read-only");
    // Section 3 F2: refuse BEFORE the first DDL statement, so a login that cannot
    // finish the plan never commits a prefix of it and leaves a half-migrated
    // database behind.
    const owner = migrationOwnerGate(preflight);
    if (!owner.ok) throw new Error(`Not an authorized migration owner: ${owner.reason}`);
    // Session lock is safe here because this command requires a direct connection.
    await client.query("select pg_advisory_lock(727001)"); locked=true;
    await client.query(`create table if not exists public.schema_migrations(
      name text primary key,checksum text,applied_at timestamptz not null default now())`);
    const oldExists=(await client.query("select to_regclass('public._local_migrations') as t")).rows[0]?.t;
    if(oldExists) await client.query(`insert into public.schema_migrations(name,applied_at)
      select name,applied_at from public._local_migrations on conflict(name) do nothing`);
    const applied=new Map((await client.query("select name,checksum from public.schema_migrations")).rows.map((r)=>[r.name,r.checksum]));
    let count=0;
    for(const file of files){
      const sql=readFileSync(join(dir,file),"utf8"); const checksum=sha256(sql); const prior=applied.get(file);
      if(prior!==undefined){
        if(prior===null){ await client.query("update public.schema_migrations set checksum=$2 where name=$1 and checksum is null",[file,checksum]); continue; }
        if(prior!==checksum) throw new Error(`Migration integrity failure: ${file} checksum changed after application`);
        continue;
      }
      log(`applying ${file}`);
      try{
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into public.schema_migrations(name,checksum) values($1,$2)",[file,checksum]);
        await client.query("commit"); count++;
      }catch(error){await client.query("rollback").catch(()=>undefined);throw new Error(`Migration ${file} failed: ${error.message}`);}
    }
    return count;
  }finally{
    if(catalogClient){
      if(catalogLocked) await catalogClient.query("select pg_advisory_unlock(727002)").catch(()=>undefined);
      await catalogClient.end().catch(()=>undefined);
    }
    if(locked) await client.query("select pg_advisory_unlock(727001)").catch(()=>undefined);
    await client.end();
  }
}
