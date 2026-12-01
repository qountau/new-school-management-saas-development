// Local sandbox migration runner (plain PostgreSQL).
// On real Supabase use `supabase db push` instead; the SQL files in
// supabase/migrations are the single source of truth for both.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

export async function runLocalMigrations(databaseUrl, root = process.cwd(), log = console.log) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // Serialise concurrent runners (e.g. several server workers booting).
    await client.query("select pg_advisory_lock(727001)");
    await client.query(readFileSync(join(root, "supabase/local/00_supabase_shim.sql"), "utf8"));
    await client.query(
      "create table if not exists public._local_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const dir = join(root, "supabase/migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const applied = new Set((await client.query("select name from public._local_migrations")).rows.map((r) => r.name));
    let count = 0;
    for (const file of files) {
      if (applied.has(file)) continue;
      log(`applying ${file}`);
      try {
        await client.query("begin");
        await client.query(readFileSync(join(dir, file), "utf8"));
        await client.query("insert into public._local_migrations (name) values ($1)", [file]);
        await client.query("commit");
        count += 1;
      } catch (err) {
        await client.query("rollback");
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }
    await client.query("select pg_advisory_unlock(727001)");
    return count;
  } finally {
    await client.end();
  }
}
