/**
 * Section 3 — sessions: expiry, renewal, logout.
 *
 * The configuration claims 7-day expiry with a 1-day `updateAge`, but configuration is
 * not behaviour. These tests move time in the database rather than waiting a week:
 * the session table's `expiresAt` and `updatedAt` are the only things the server reads.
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
const SIGN_IN = `${ORIGIN}/api/auth/sign-in/email`;
const SESSION = `${ORIGIN}/api/auth/get-session`;
const SIGN_OUT = `${ORIGIN}/api/auth/sign-out`;

const cookieOf = (response) =>
  (response.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

async function signInAs(tag) {
  const email = `sess.${tag}.${randomUUID().slice(0, 6)}@s3.test.local`;
  const password = "Session-Password-31!";
  await admin.query('delete from better_auth."rateLimit"');
  await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email, password, name: "S" }),
    }),
  );
  await admin.query('update better_auth."user" set "emailVerified"=true where email=$1', [email]);
  const signIn = await auth.handler(
    new Request(SIGN_IN, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
  );
  assert.equal(signIn.status, 200, "the session fixture could not sign in");
  return { email, cookie: cookieOf(signIn) };
}

const sessionStatus = async (cookie) => {
  const r = await auth.handler(new Request(SESSION, { headers: { cookie, origin: ORIGIN } }));
  const body = await r.json().catch(() => null);
  return { status: r.status, user: body?.user ?? null };
};

test("S3-13 § a session past its expiry is refused, and revocation is server-side", async () => {
  const { email, cookie } = await signInAs("expiry");
  assert.ok((await sessionStatus(cookie)).user, "the fresh session did not work");

  // Time passes: the row is now past expiresAt. Nothing else changes.
  await admin.query(
    `update better_auth.session set "expiresAt" = now() - interval '1 minute'
      where "userId" = (select id from better_auth."user" where email = $1)`,
    [email],
  );
  const after = await sessionStatus(cookie);
  assert.equal(after.user, null, "an expired session still resolved to a user");

  const rows = await admin.query(
    `select count(*)::int n from better_auth.session
      where "userId" = (select id from better_auth."user" where email = $1)`,
    [email],
  );
  assert.equal(rows.rows[0].n, 0, "the expired session row was left behind");
});

test("S3-13 § signing out ends the session for the cookie that is presented, not just in the browser", async () => {
  const { cookie } = await signInAs("logout");
  assert.ok((await sessionStatus(cookie)).user, "the fresh session did not work");

  const out = await auth.handler(
    new Request(SIGN_OUT, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", cookie },
      body: JSON.stringify({}),
    }),
  );
  assert.equal(out.status, 200, "sign-out failed");

  // Replaying the same cookie is the classic "logout only cleared my browser" defect.
  const replayed = await sessionStatus(cookie);
  assert.equal(replayed.user, null, "the cookie still worked after signing out");
});

test("S3-13 § a session is renewed by activity, but only after the update age", async () => {
  const { email, cookie } = await signInAs("renewal");
  const expiry = async () =>
    (
      await admin.query(
        `select "expiresAt" from better_auth.session
          where "userId" = (select id from better_auth."user" where email = $1)`,
        [email],
      )
    ).rows[0].expiresAt;

  // Fresh session: an immediate read must NOT extend anything.
  const before = await expiry();
  await sessionStatus(cookie);
  assert.equal(
    (await expiry()).getTime(),
    before.getTime(),
    "the session expiry moved on a read that was younger than updateAge",
  );

  // Age the session past updateAge but keep it valid, then read again.
  await admin.query(
    `update better_auth.session
        set "updatedAt" = now() - interval '2 days',
            "expiresAt" = now() + interval '1 day'
      where "userId" = (select id from better_auth."user" where email = $1)`,
    [email],
  );
  const aged = await expiry();
  await sessionStatus(cookie);
  const renewed = await expiry();
  assert.ok(
    renewed.getTime() > aged.getTime(),
    "an old session was not renewed on use, so every user would be logged out at the fixed expiry",
  );
});
