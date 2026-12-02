// First-run owner bootstrap. Better Auth owns credential creation and sends all
// verification/recovery links through configured SMTP; this script never prints secrets.
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { auth } from "../src/lib/better-auth";
import { pool } from "../src/db";

const [rawEmail, fullName = "Platform Owner"] = process.argv.slice(2);
const email = rawEmail?.trim().toLowerCase();
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Usage: npm run bootstrap:owner -- you@example.com "Your Full Name"');
  process.exit(1);
}

try {
  let user = (await pool.query<{ id: string }>(`select id from better_auth."user" where email=$1`, [email])).rows[0];
  if (!user) {
    const created = await auth.api.signUpEmail({ body: {
      email, name: fullName.trim(), password: randomBytes(32).toString("base64url"), callbackURL: "/login?verified=1",
    }});
    user = { id: created.user.id };
  }
  await pool.query(`insert into public.platform_admins(user_id,note) values($1::uuid,'owner bootstrap')
    on conflict(user_id) do update set note=excluded.note`, [user.id]);
  await auth.api.requestPasswordReset({ body: { email, redirectTo: "/reset" } });
  console.log(`Platform owner ready: ${email}. Verification/recovery instructions were sent by email. TOTP enrollment is mandatory on first platform access.`);
} catch (error) {
  console.error("Bootstrap failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await pool.end();
}
