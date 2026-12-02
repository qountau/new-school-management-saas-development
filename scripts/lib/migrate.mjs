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

export async function runLocalMigrations(databaseUrl,root=process.cwd(),log=console.log) {
  validateDirectMigrationUrl(databaseUrl);
  const dir=join(root,"db/migrations");
  const files=validateMigrationFiles(readdirSync(dir).filter((f)=>f.endsWith(".sql")).sort());
  const client=new pg.Client({connectionString:databaseUrl,application_name:"shuledesk-migrations"});
  await client.connect();
  let locked=false;
  try {
    const preflight=(await client.query("select current_user, current_setting('transaction_read_only') as read_only")).rows[0];
    if (preflight.read_only!=="off") throw new Error("Migration connection is read-only");
    if (["anon","authenticated","better_auth_runtime","maintenance_service","settlement_service"].includes(preflight.current_user)) {
      throw new Error(`Role ${preflight.current_user} is not an authorized migration owner`);
    }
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
    if(locked) await client.query("select pg_advisory_unlock(727001)").catch(()=>undefined);
    await client.end();
  }
}
