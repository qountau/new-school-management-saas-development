// Static companion to database authorization tests. This scanner cannot prove
// SQL safety; it inventories application SQL and fails when a table operation
// depends on owner/BYPASSRLS privileges. `npm run check:rls` and DB fixture tests
// remain the authoritative runtime checks.
//
//   DATABASE_URL=... DB_APP_ROLE=authenticated node scripts/audit-rls-writes.mjs
import "dotenv/config";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import pg from "pg";

if (process.argv.slice(2).length) {
  console.error("audit-rls-writes does not support report-only mode; findings must fail CI.");
  process.exit(2);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const role = process.env.DB_APP_ROLE;
if (!role || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("DB_APP_ROLE is required and must be valid");

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx)$/.test(name) && files.push(path);
  }
})("src");

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const tables = new Set((await client.query(
  "select tablename from pg_tables where schemaname='public'",
)).rows.map((r) => r.tablename));

const operations = new Map();
const dynamicSql = [];
const elevated = [];
const add = (op, table, file, index) => {
  if (!tables.has(table)) return;
  const line = readFileSync(file, "utf8").slice(0, index).split("\n").length;
  operations.set(`${op}:${table}:${file}:${line}`, { op, table, file: relative(process.cwd(), file), line });
};

for (const file of files) {
  const source = readFileSync(file, "utf8");
  const patterns = [
    [/(?:from|join)\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi, "SELECT"],
    [/insert\s+into\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi, "INSERT"],
    [/update\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi, "UPDATE"],
    [/delete\s+from\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi, "DELETE"],
  ];
  for (const [regex, op] of patterns) {
    for (const match of source.matchAll(regex)) add(op, match[1], file, match.index ?? 0);
  }

  // Inventory interpolation inside strings that contain SQL keywords. These
  // are reported for review; table authorization is still checked below. The
  // current instances build WHERE fragments from fixed server-side clauses and
  // pass user values separately as $n parameters.
  for (const match of source.matchAll(/`[^`]*(?:select|insert|update|delete)[^`]*\$\{[^`]+`/gis)) {
    const line = source.slice(0, match.index ?? 0).split("\n").length;
    dynamicSql.push(`${relative(process.cwd(), file)}:${line}`);
  }
  for (const match of source.matchAll(/set\s+local\s+role\s+([^;\n`]+)/gi)) {
    const line = source.slice(0, match.index ?? 0).split("\n").length;
    elevated.push(`${relative(process.cwd(), file)}:${line} (${match[1].trim()})`);
  }
}

const bad = [];
for (const item of operations.values()) {
  let allowed = (await client.query(
    "select has_table_privilege($1,$2,$3) as ok",
    [role, `public.${item.table}`, item.op],
  )).rows[0].ok;
  // Notification actions intentionally receive UPDATE only on read_at; granting
  // table-wide UPDATE would let clients rewrite security-relevant source data.
  if (!allowed && item.op === "UPDATE" && item.table === "notifications") {
    const columns=(await client.query(
      "select has_column_privilege($1,'public.notifications','read_at','UPDATE') read_at, has_column_privilege($1,'public.notifications','user_id','UPDATE') user_id, has_column_privilege($1,'public.notifications','kind','UPDATE') kind, has_column_privilege($1,'public.notifications','message_outbox_id','UPDATE') source",
      [role],
    )).rows[0];
    allowed=columns.read_at&&!columns.user_id&&!columns.kind&&!columns.source;
  }
  if (!allowed) bad.push(item);
}

// Independently reject privileged settlement interfaces exposed to the app
// role, even if no current TypeScript caller happens to mention them.
const privileged = [
  "public.issue_settlement_token(uuid,text,numeric,text,text,text,text)",
  "public.record_gateway_verification_result(uuid,text,text,text,text)",
  "public.log_platform_checkout_event(text,text,jsonb,text)",
  "public.record_storage_cleanup_run(bigint,boolean,integer,integer,integer,integer,integer,integer,text)",
];
for (const fn of privileged) {
  const exists = (await client.query("select to_regprocedure($1) is not null as ok", [fn])).rows[0].ok;
  if (!exists) continue; // migration may intentionally predate the newest boundary
  const exposed = (await client.query(
    "select has_function_privilege($1,$2,'EXECUTE') as ok", [role, fn],
  )).rows[0].ok;
  if (exposed) bad.push({ op: "EXECUTE", table: fn, file: "database ACL", line: 0 });
}
await client.end();

console.log(`Audited ${files.length} source files and ${operations.size} SQL table operation(s).`);
if (dynamicSql.length) console.log(`Dynamic SQL paths reviewed (${dynamicSql.length}):\n  ${dynamicSql.join("\n  ")}`);
if (elevated.length) console.log(`Role-switch paths reviewed (${elevated.length}):\n  ${elevated.join("\n  ")}`);

if (bad.length) {
  console.error(`\nRLS STATIC AUDIT FAILED: ${bad.length} operation(s) depend on elevated/owner access:\n`);
  for (const item of bad) {
    const target = item.op === "EXECUTE" ? item.table : `public.${item.table}`;
    console.error(`  ${item.op.padEnd(7)} ${target.padEnd(55)} ${item.file}${item.line ? `:${item.line}` : ""}`);
  }
  process.exit(1);
}
console.log(`No application table operation depends on bypassing RLS for role "${role}".`);
