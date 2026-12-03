import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const auth = readFileSync("src/lib/better-auth.ts", "utf8");
const env = readFileSync(".env.example", "utf8");

test("Better Auth is the sole application authentication dependency", () => {
  assert.equal(pkg.dependencies["better-auth"], "1.7.29");
  assert.equal(Object.keys(pkg.dependencies).some((name) => name.startsWith("@supabase/")), false);
  assert.match(auth, /requireEmailVerification:\s*true/);
  assert.match(auth, /revokeSessionsOnPasswordReset:\s*true/);
  assert.match(auth, /sendOnSignUp:\s*false/);
  assert.match(readFileSync("src/lib/auth.ts", "utf8"), /auth\.api\.sendVerificationEmail/);
});

test("platform MFA includes TOTP, recovery codes, lockout and no trusted-device bypass", () => {
  assert.match(auth, /twoFactor\(/);
  assert.match(auth, /trustDeviceMaxAge:\s*0/);
  assert.match(auth, /accountLockout:\s*\{\s*enabled:\s*true/);
  assert.match(auth, /BETTER_AUTH_SECRET/);
});

test("production configuration contains no insecure auth fallback or link preview", () => {
  assert.doesNotMatch(env, /AUTH_PROVIDER|COOKIE_INSECURE|SUPABASE/i);
  assert.match(env, /SMTP_HOST/);
  assert.match(env, /MAIL_FROM/);
});

test("owner provisioning never returns or renders activation credentials",()=>{const service=readFileSync("src/lib/auth.ts","utf8"),actions=readFileSync("src/app/platform/actions.ts","utf8"),forms=readFileSync("src/app/platform/_components/forms.tsx","utf8");for(const source of [service,actions,forms])assert.doesNotMatch(source,/setupUrl|resetToken|activationLink|copy setup|send on WhatsApp/i);assert.match(actions,/activation email delivery failed/i);});
test("owner lookup stays behind the narrow platform boundary",()=>{const service=readFileSync("src/lib/auth.ts","utf8"),migration=readFileSync("db/migrations/20261203000017_platform_owner_provisioning.sql","utf8");assert.doesNotMatch(service,/authPool\.query[^;]*auth\.users/s);assert.match(migration,/platform_resolve_legacy_identity/);assert.match(migration,/revoke all on function public\.platform_resolve_legacy_identity\(text\) from public,anon,authenticated,service_role,better_auth_runtime/);assert.doesNotMatch(migration,/grant\s+select\s+on\s+auth\.users/i);});
