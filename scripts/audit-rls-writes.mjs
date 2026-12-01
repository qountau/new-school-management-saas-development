// Lists application SQL that only works because the app connects as the table OWNER (bypassing RLS).
// Each finding must become a SECURITY DEFINER function (with its own permission check) or get an explicit
// grant + policy BEFORE DB_APP_ROLE can be switched on. See docs/SECURITY-ROLLOUT.md.
//   DATABASE_URL=... node scripts/audit-rls-writes.mjs [--report]
import "dotenv/config";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const role = process.env.DB_APP_ROLE || "authenticated";
const files = [];
(function walk(d) { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) && files.push(p); } })("src");
const writes = new Map();
const reads = new Map();
for (const f of files) {
  const s = readFileSync(f, "utf8");
  for (const m of s.matchAll(/(?:from|join)\s+public\.(\w+)/gi)) reads.set(`${m[1]} ${f}`, { table: m[1], f });
  for (const [re, op] of [[/insert\s+into\s+public\.(\w+)/gi, "INSERT"], [/update\s+public\.(\w+)/gi, "UPDATE"], [/delete\s+from\s+public\.(\w+)/gi, "DELETE"]])
    for (const m of s.matchAll(re)) writes.set(`${op} ${m[1]} ${f}`, { op, table: m[1], f });
}
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const bad = [];
for (const w of writes.values()) {
  const ex = (await c.query("select to_regclass($1) is not null as e", [`public.${w.table}`])).rows[0].e;
  if (!ex) continue;
  const ok = (await c.query("select has_table_privilege($1, $2, $3) as ok", [role, `public.${w.table}`, w.op])).rows[0].ok;
  if (!ok) bad.push(w);
}
for (const r of reads.values()) {
  const ex = (await c.query("select to_regclass($1) is not null as e", [`public.${r.table}`])).rows[0].e;
  if (!ex) continue;
  const ok = (await c.query("select has_table_privilege($1, $2, 'SELECT') as ok", [role, `public.${r.table}`])).rows[0].ok;
  if (!ok) bad.push({ op: "SELECT", table: r.table, f: r.f });
}
await c.end();
if (bad.length === 0) { console.log(`No application read or write depends on bypassing RLS for role "${role}".`); process.exit(0); }
console.log(`${bad.length} read/write path(s) the role "${role}" cannot perform:\n`);
for (const b of bad) console.log(`  ${b.op.padEnd(6)} public.${b.table.padEnd(22)} ${b.f}`);
process.exit(process.argv.includes("--report") ? 0 : 1);
