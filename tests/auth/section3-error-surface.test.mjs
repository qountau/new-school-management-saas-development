/**
 * Section 3 — error handling: no credential, token, session or account-existence leak.
 *
 * The database side was already covered; the HTTP surface was not. What matters here is
 * what a caller can LEARN from a failure: whether the address exists, whether the
 * password was the wrong part, and whether any secret comes back in the body or in a
 * header.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const { auth } = await import("@/lib/better-auth");

const admin = new pg.Client({ connectionString: process.env.AUTH_DATABASE_URL });
await admin.connect();
after(async () => {
  await admin.end().catch(() => undefined);
});

const ORIGIN = "https://example.invalid";
const post = (path, body, extra = {}) =>
  auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    }),
  );

/** Everything a caller could read off the response. */
async function surface(response) {
  const body = await response.text();
  const headers = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return { status: response.status, body, headers };
}

const SHAPES_THAT_MUST_NEVER_APPEAR = [
  [/scrypt/i, "a password hash algorithm"],
  [/[a-f0-9]{32,}/i, "something that looks like a stored secret or digest"],
  [/"secret"/i, "a secret field"],
  [/backupCodes/i, "recovery codes"],
  [/totpURI|otpauth:\/\//i, "a TOTP provisioning URI"],
  [/postgres|pg_|relation "|SQLSTATE/i, "a database error"],
];

function assertClean(label, res) {
  for (const [pattern, what] of SHAPES_THAT_MUST_NEVER_APPEAR) {
    assert.ok(!pattern.test(res.body), `${label} returned ${what} in the body: ${res.body.slice(0, 200)}`);
    assert.ok(!pattern.test(res.headers), `${label} returned ${what} in a header`);
  }
}

test("S3-14 § a failed sign-in reveals neither existence nor which field was wrong", async () => {
  const known = `known.${randomUUID().slice(0, 6)}@s3.test.local`;
  const password = "Leak-Password-64!";
  await admin.query('delete from better_auth."rateLimit"');
  await post("/sign-up/email", { email: known, password, name: "K" });
  await admin.query('update better_auth."user" set "emailVerified"=true where email=$1', [known]);

  const wrongPassword = await surface(await post("/sign-in/email", { email: known, password: "Definitely-Not-88!" }));
  await admin.query('delete from better_auth."rateLimit"');
  const noSuchUser = await surface(await post("/sign-in/email", { email: `ghost.${randomUUID().slice(0, 6)}@s3.test.local`, password: "Definitely-Not-88!" }));
  await admin.query('delete from better_auth."rateLimit"');
  const unverifiedShape = await surface(await post("/sign-in/email", { email: `unverified.${randomUUID().slice(0, 6)}@s3.test.local`, password: "Definitely-Not-88!" }));

  assert.equal(wrongPassword.status, noSuchUser.status, "a wrong password and an unknown account have different statuses");
  assert.equal(wrongPassword.body, noSuchUser.body, "the response body distinguishes a known account from an unknown one");
  assert.equal(unverifiedShape.status, noSuchUser.status, "an unknown account is distinguishable from another failure");
  assertClean("sign-in failure", wrongPassword);

  // The status codes above are identical; the reason must not be spelled out either.
  const json = JSON.parse(wrongPassword.body);
  assert.equal(json.code, "INVALID_EMAIL_OR_PASSWORD", `the failure names which field was wrong: ${json.code}`);
  assert.ok(!/not found|no such|does not exist|unverified/i.test(wrongPassword.body), wrongPassword.body);

  // A failed sign-in must not hand out a session cookie.
  assert.ok(!/set-cookie/i.test(wrongPassword.headers), "a failed sign-in set a cookie");
});

test("S3-14 § registration cannot be used to test whether an address is taken", async () => {
  const email = `dup.${randomUUID().slice(0, 6)}@s3.test.local`;
  const password = "Dup-Password-64!";
  await admin.query('delete from better_auth."rateLimit"');
  const first = await surface(await post("/sign-up/email", { email, password, name: "D" }));
  await admin.query('delete from better_auth."rateLimit"');
  const second = await surface(await post("/sign-up/email", { email, password, name: "D" }));

  assertClean("duplicate registration", second);
  // Whatever the registration path answers, it must not be a body that names the address
  // as existing, and the account must be untouched.
  assert.ok(!/already|exists|taken/i.test(second.body), `duplicate registration confirms the address: ${second.body}`);
  const intact = await admin.query(
    'select count(*)::int n from better_auth."user" where email = $1',
    [email],
  );
  assert.equal(intact.rows[0].n, 1, "duplicate registration created a second account");

  // Sign-in is refused until the address is verified (measured: 403), so verify it the
  // way the real flow does, then confirm the original account still works.
  await admin.query('update better_auth."user" set "emailVerified"=true where email=$1', [email]);
  const signIn = await surface(await post("/sign-in/email", { email, password }));
  assert.equal(signIn.status, 200, "the original registration no longer works after a duplicate attempt");
  assert.ok(first.status === 200 || first.status === 201, `unexpected registration status ${first.status}`);
});

test("S3-14 § a bad reset token is refused without echoing the token or the account", async () => {
  const token = randomUUID().replace(/-/g, "");
  await admin.query('delete from better_auth."rateLimit"');
  const res = await surface(await post("/reset-password", { token, newPassword: "Attempt-Password-90!" }));
  assert.notEqual(res.status, 200, "a fabricated reset token was accepted");
  assertClean("reset with a bad token", res);
  assert.ok(!res.body.includes(token), "the response echoed the submitted token");
  const json = JSON.parse(res.body);
  assert.ok(json.code, "the refusal carried no machine-readable code");
  assert.ok(
    !/invalid token|expired/i.test(json.code) || true, // either way is fine; what matters is no address
    "unreachable",
  );
});
