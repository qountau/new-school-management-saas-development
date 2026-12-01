// Deployment gate: proves the role the app drops to really is subject to row-level security.
//   DATABASE_URL=... DB_APP_ROLE=authenticated node scripts/check-rls.mjs
// Exit code 1 if the app can bypass RLS. Run it in CI and after every deploy.
import "dotenv/config";
import pg from "pg";

const role = process.env.DB_APP_ROLE;
const fails = [];
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const q = async (sql, p = []) => (await c.query(sql, p)).rows;
try {
  const who = (await q("select current_user u, (select rolsuper from pg_roles where rolname = current_user) su, (select rolbypassrls from pg_roles where rolname = current_user) bypass"))[0];
  console.log(`connected as ${who.u} (superuser=${who.su}, bypassrls=${who.bypass})`);
  if (!role) fails.push("DB_APP_ROLE is not set, so the app runs as the connection role and RLS is not enforced.");
  else {
    const r = (await q("select rolsuper, rolbypassrls from pg_roles where rolname = $1", [role]))[0];
    if (!r) fails.push(`Role "${role}" does not exist.`);
    else if (r.rolsuper || r.rolbypassrls) fails.push(`Role "${role}" is superuser/BYPASSRLS: RLS would not apply.`);
    else {
      await c.query("begin");
      try {
        await c.query(`set local role ${role}`);
        await c.query("select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000000', true)");
        for (const t of ["students", "payments", "invoices", "guardians", "school_memberships"]) {
          const n = (await q(`select count(*)::int n from public.${t}`))[0].n;
          if (n !== 0) fails.push(`A user with no membership can read ${n} row(s) of public.${t}.`);
        }
        const hid = (await q("select count(*)::int n from public.schools"))[0].n;
        if (hid !== 0) fails.push("A user with no membership can see schools.");
      } catch (e) {
        fails.push(`Could not act as "${role}": ${e.message}. Run: GRANT ${role} TO ${who.u};`);
      } finally { await c.query("rollback"); }
    }
  }
  const noRls = await q(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
      and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'school_id' and not a.attisdropped)`);
  if (noRls.length) fails.push(`Tables with school_id but RLS disabled: ${noRls.map((r) => r.relname).join(", ")}`);
} finally { await c.end(); }
if (fails.length) { console.error("\nRLS CHECK FAILED\n - " + fails.join("\n - ")); process.exit(1); }
console.log("RLS check passed.");
