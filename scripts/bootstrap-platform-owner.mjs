// FIRST-RUN SETUP. Creates YOUR platform-owner account and prints a one-time link to choose your password.
//   node scripts/bootstrap-platform-owner.mjs you@example.com "Your Full Name"
// Runs with the database-owner connection (DATABASE_URL) and needs AUTH_SECRET. There is no web endpoint for
// this, so nobody else can ever make themselves a platform administrator. School owners are created from the
// platform console afterwards (Platform > New school).
import "dotenv/config";
import { createHmac, randomBytes, scrypt } from "node:crypto";
import pg from "pg";

const [email, fullName = "Platform Owner"] = process.argv.slice(2);
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Usage: node scripts/bootstrap-platform-owner.mjs you@example.com "Your Full Name"');
  process.exit(1);
}
const secret = process.env.AUTH_SECRET;
if (!secret || secret.length < 32) { console.error("AUTH_SECRET (>= 32 characters) must be set."); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("DATABASE_URL must be set."); process.exit(1); }

const hashPassword = (pw) => new Promise((res, rej) => {
  const salt = randomBytes(16);
  scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, key) => (e ? rej(e) : res(`scrypt:${salt.toString("hex")}:${key.toString("hex")}`)));
});
const token = randomBytes(24).toString("base64url");
const tokenHash = createHmac("sha256", secret).update(`reset:${token}`).digest("hex");

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
try {
  await c.query("begin");
  let id = (await c.query("select id from auth.users where lower(email) = lower($1)", [email])).rows[0]?.id;
  if (!id) {
    id = (await c.query(
      `insert into auth.users (email, encrypted_password, raw_user_meta_data) values (lower($1), $2, jsonb_build_object('full_name', $3::text)) returning id`,
      [email, await hashPassword(randomBytes(24).toString("base64url")), fullName])).rows[0].id;
  }
  await c.query("insert into public.platform_admins (user_id, note) values ($1, 'bootstrap script') on conflict (user_id) do nothing", [id]);
  await c.query("update auth.users set password_reset_token = $2, password_reset_expires = now() + interval '24 hours' where id = $1", [id, tokenHash]);
  await c.query("commit");
  const base = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
  console.log(`\nPlatform owner ready: ${email}\n\nOpen this one-time link (valid 24 hours) to choose your password:\n  ${base}/reset/${token}\n\nThen sign in and open  ${base}/platform\n`);
} catch (e) {
  await c.query("rollback").catch(() => undefined);
  console.error("Failed:", e.message);
  process.exitCode = 1;
} finally {
  await c.end();
}
