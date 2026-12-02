// Grants platform-administrator access to an EXISTING account.
// Usage: node scripts/create-platform-admin.mjs someone@example.com "reason / note"
// Runs with the database owner connection (DATABASE_URL). There is intentionally no
// web endpoint and no school role that can do this, so a school owner can never
// promote themselves. Use only from an audited direct-owner operator environment.
import "dotenv/config";
import pg from "pg";

const [email, note = "created by operator script"] = process.argv.slice(2);
if (!email) {
  console.error('Usage: node scripts/create-platform-admin.mjs email@example.com "note"');
  process.exit(1);
}
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
try {
  const u = await c.query("select id from auth.users where lower(email) = lower($1)", [email]);
  if (u.rowCount === 0) throw new Error("No account with that email. Register the account first.");
  await c.query("insert into public.platform_admins (user_id, note) values ($1, $2) on conflict (user_id) do nothing", [u.rows[0].id, note]);
  console.log(`Platform administrator access granted to ${email}`);
} finally {
  await c.end();
}
