// Integration proof for migration reliability. Requires a PostgreSQL connection
// role allowed to CREATE/DROP disposable databases (the CI postgres:16 service).
import "dotenv/config";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { runLocalMigrations } from "./lib/migrate.mjs";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const source = new URL(process.env.DATABASE_URL);
const suffix = `${process.pid}_${Date.now()}`;
const db = `shuledesk_upgrade_${suffix}`.replace(/[^a-z0-9_]/g, "");
const adminUrl = new URL(source); adminUrl.pathname = "/postgres";
const dbUrl = new URL(source); dbUrl.pathname = `/${db}`;
const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
const root = mkdtempSync(join(tmpdir(), "shuledesk-migrations-"));

try {
  await admin.query(`create database ${db}`);
  cpSync("supabase/local", join(root, "supabase/local"), { recursive: true });
  const out = join(root, "supabase/migrations");
  mkdirSync(out, { recursive: true });
  for (const file of readdirSync("supabase/migrations").sort()) {
    if (file <= "20261130000011_secure_platform_settlement.sql") {
      cpSync(join("supabase/migrations", file), join(out, file), { recursive: true, force: true });
    }
  }

  const baseCount = await runLocalMigrations(dbUrl.toString(), root, () => undefined);
  if (baseCount !== 38) throw new Error(`Expected 38 pre-repair migrations, applied ${baseCount}`);
  const upgraded = await runLocalMigrations(dbUrl.toString(), process.cwd(), () => undefined);
  if (upgraded !== 5) throw new Error(`Expected 5 upgrade migrations, applied ${upgraded}`);
  const rerun = await runLocalMigrations(dbUrl.toString(), process.cwd(), () => undefined);
  if (rerun !== 0) throw new Error(`Idempotent re-run unexpectedly applied ${rerun} migration(s)`);

  const check = new pg.Client({ connectionString: dbUrl.toString() });
  await check.connect();
  const rows = (await check.query(`select p.proargnames
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname='issue_settlement_token'`)).rows;
  await check.end();
  const expected = "p_school,p_order,p_amount,p_currency,p_transid,p_reference,p_domain";
  if (rows.length !== 1 || rows[0].proargnames.join(",") !== expected) {
    throw new Error("Upgrade did not converge on the canonical settlement-token contract");
  }
  console.log("Migration upgrade verification passed: 38 base + 5 upgrade, canonical contract, idempotent re-run.");
} finally {
  await admin.query(`drop database if exists ${db} with (force)`).catch(() => undefined);
  await admin.end();
  rmSync(root, { recursive: true, force: true });
}
