/**
 * Section 3 — "the right person enters". The second factor is the assurance gate for
 * a stolen password, so it has to be measured like one: can an attacker who already
 * has the password grind TOTP codes, and does rotating the source address help them?
 *
 * Measured before these tests existed: nothing in the suite exercised the TOTP
 * verification path at all. A first probe of mine reused one challenge, which told me
 * nothing useful — reusing a challenge hits the per-challenge budget (400) and is not
 * the shape of a real attack. The tests below mint a FRESH challenge for every attempt,
 * which is what a real attacker does.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";

const { auth } = await import("@/lib/better-auth");

const admin = new pg.Client({ connectionString: process.env.AUTH_DATABASE_URL });
await admin.connect();
after(async () => {
  await admin.end().catch(() => undefined);
});

const ORIGIN = "https://example.invalid";
const headers = (cookie) => ({
  origin: ORIGIN,
  "content-type": "application/json",
  ...(cookie ? { cookie } : {}),
});

const cookies = (response) =>
  (response.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

const post = (path, body, cookie, extra) =>
  auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { ...headers(cookie), ...extra },
      body: JSON.stringify(body),
    }),
  );

/** RFC 6238, SHA-1, 6 digits, 30s step — the same thing an authenticator app does. */
function totp(secret, offsetSteps = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(
    Array.from({ length: Math.floor(bits.length / 8) }, (_, i) =>
      parseInt(bits.slice(i * 8, i * 8 + 8), 2),
    ),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offsetSteps));
  const digest = createHmac("sha1", key).update(counter).digest();
  const o = digest[19] & 0xf;
  const code =
    (((digest[o] & 0x7f) << 24) | (digest[o + 1] << 16) | (digest[o + 2] << 8) | digest[o + 3]) %
    1_000_000;
  return String(code).padStart(6, "0");
}

async function enrolMfa(tag) {
  const email = `mfa.${tag}.${randomUUID().slice(0, 6)}@s3.test.local`;
  const password = "Mfa-Password-55!";
  await admin.query('delete from better_auth."rateLimit"');
  await post("/sign-up/email", { email, password, name: "M" });
  // Email verification is required before sign-in (measured: 403 otherwise), so the
  // account is verified the way the real flow would.
  await admin.query('update better_auth."user" set "emailVerified"=true where email=$1', [email]);

  const first = await post("/sign-in/email", { email, password });
  assert.equal(first.status, 200, "the enrolled account could not sign in");

  const enabled = await post("/two-factor/enable", { password }, cookies(first));
  assert.equal(enabled.status, 200, "two-factor enrolment failed");
  const { totpURI } = await enabled.json();
  const secret = new URL(totpURI).searchParams.get("secret");
  assert.ok(secret, "enrolment returned no TOTP secret");

  const confirmed = await post("/two-factor/verify-totp", { code: totp(secret) }, cookies(first));
  assert.equal(confirmed.status, 200, "a valid TOTP did not confirm enrolment");

  return { email, password, secret };
}

test("S3-12 § wrong second-factor codes lock the account, however the source address is rotated", async () => {
  const { email, password } = await enrolMfa("grind");
  const seen = [];
  let firstLockAt = -1;

  for (let i = 0; i < 12; i += 1) {
    // Neither of these may be the thing that stops the attack: a fresh challenge and a
    // fresh source address on every attempt, and the per-IP limiter cleared.
    await admin.query('delete from better_auth."rateLimit"');
    const challenge = cookies(await post("/sign-in/email", { email, password }));
    const response = await post(
      "/two-factor/verify-totp",
      { code: "000001" },
      challenge,
      { "x-forwarded-for": `203.0.113.${i + 1}` },
    );
    const body = await response.json().catch(() => ({}));
    seen.push(`${response.status}:${body?.code ?? ""}`);
    if (firstLockAt < 0 && response.status === 429) firstLockAt = i;
  }

  assert.ok(
    firstLockAt >= 0,
    `12 wrong codes were accepted for verification without a lock: ${seen.join(" ")}`,
  );
  assert.ok(
    firstLockAt <= 10,
    `the lock only engaged after ${firstLockAt + 1} attempts, leaving far too much room to guess`,
  );
  // Everything after the lock must stay locked — the attacker cannot simply wait for
  // a fresh challenge to reset the budget.
  assert.ok(
    seen.slice(firstLockAt).every((s) => s.startsWith("429")),
    `the lock did not hold: ${seen.join(" ")}`,
  );

  const row = (
    await admin.query(
      'select "lockedUntil" from better_auth."twoFactor" where "userId"=(select id from better_auth."user" where email=$1)',
      [email],
    )
  ).rows[0];
  assert.ok(row?.lockedUntil, "the account is not actually locked in the table");
});

test("S3-12 § a locked account cannot be opened with a correct code either", async () => {
  const { email, password, secret } = await enrolMfa("locked");
  for (let i = 0; i < 8; i += 1) {
    await admin.query('delete from better_auth."rateLimit"');
    const challenge = cookies(await post("/sign-in/email", { email, password }));
    const r = await post("/two-factor/verify-totp", { code: "000001" }, challenge, {
      "x-forwarded-for": `198.51.100.${i + 1}`,
    });
    await r.text();
  }

  // The genuine owner now presents the correct code. The lock is per account and is
  // not lifted by knowing the secret, so this must STILL be refused — otherwise the
  // lock would only slow a guessing attack that already has the right answer.
  await admin.query('delete from better_auth."rateLimit"');
  const challenge = cookies(await post("/sign-in/email", { email, password }));
  const correct = await post("/two-factor/verify-totp", { code: totp(secret) }, challenge);
  const body = await correct.json().catch(() => ({}));
  assert.equal(correct.status, 429, `a locked account accepted a code: ${correct.status} ${body?.code}`);
  assert.equal(body?.code, "ACCOUNT_TEMPORARILY_LOCKED");
});
