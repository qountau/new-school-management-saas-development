// Local sandbox migration runner (plain PostgreSQL).
// On real Supabase use `supabase db push` instead; the SQL files in
// supabase/migrations are the single source of truth for both.
//
// Guarantees:
//   * deterministic order      - files are applied by (version, filename)
//   * unique versions          - two files may never share a version prefix
//                                (Supabase rejects duplicates; this is how the
//                                20261130000012 conflict that broke CI arose)
//   * atomic migrations        - each file runs in ONE transaction together with
//                                its history row, so a failure leaves no
//                                partially applied schema
//   * idempotent re-runs       - applied files are recorded in
//                                public._local_migrations and skipped
//   * concurrency safe         - a session advisory lock serialises runners
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const FILE_NAME = /^\d{14}_[a-z0-9_]+\.sql$/;

/** Throws when the migration set is not valid (bad name or duplicate version). */
export function validateMigrationFiles(files) {
  const seen = new Map();
  for (const f of files) {
    if (!FILE_NAME.test(f)) {
      throw new Error(`Invalid migration file name "${f}": expected <14-digit version>_<lower_snake_case>.sql`);
    }
    const version = f.slice(0, 14);
    if (seen.has(version)) {
      throw new Error(
        `Duplicate migration version ${version}: "${seen.get(version)}" and "${f}". ` +
          `Every migration must have a unique version (Supabase and this runner both require it).`,
      );
    }
    seen.set(version, f);
  }
  return files;
}

export async function runLocalMigrations(databaseUrl, root = process.cwd(), log = console.log) {
  const dir = join(root, "supabase/migrations");
  const files = validateMigrationFiles(readdirSync(dir).filter((f) => f.endsWith(".sql")).sort());

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let locked = false;
  try {
    // Serialise concurrent runners (e.g. several server workers booting).
    await client.query("select pg_advisory_lock(727001)");
    locked = true;
    await client.query(readFileSync(join(root, "supabase/local/00_supabase_shim.sql"), "utf8"));
    await client.query(
      "create table if not exists public._local_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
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
        await client.query("rollback").catch(() => undefined);
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }
    return count;
  } finally {
    if (locked) await client.query("select pg_advisory_unlock(727001)").catch(() => undefined);
    await client.end();
  }
}
