// Section 3 — session revocation behaviour that the database cannot enforce.
//
// The DB guarantees that a suspended or removed member can read nothing (proven in
// tests/db/section3-identity-lifecycle.test.mjs). These probes cover the layer above:
// what happens to a session that is already minted when credentials change.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const { auth } = await import("@/lib/better-auth");

const DB = process.env.AUTH_DATABASE_URL ?? process.env.DATABASE_URL;
const root = new pg.Client({ connectionString: DB });
const tag = randomUUID().slice(0, 8);
const email = `s3-session-${tag}@s3.test.local`;
const password = "Session-Integrity-93!";
let userId;

const call = (path, body, cookie) => auth.handler(new Request(`https://example.invalid/api/auth${path}`, {
  method: body === undefined ? "GET" : "POST",
  headers: { origin: "https://example.invalid", ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}));
const cookieOf = (r) => {
  const values = r.headers.getSetCookie?.() ?? [];
  if (values.length) return values.map((v) => v.split(";", 1)[0]).join("; ");
  return r.headers.get("set-cookie")?.match(/([^;,\s]*better-auth[^=]*=[^;,]+)/g)?.join("; ") ?? "";
};
const sessionsOf = async () => (await root.query(
  'select id, "createdAt" from better_auth.session where "userId"=$1', [userId])).rows;

before(async () => {
  await root.connect();
  // create a verified identity, then sign in twice — two independent browser sessions
  await root.query('delete from better_auth."rateLimit"');
  const up = await call("/sign-up/email", { email, password, name: "Session Integrity" });
  const upBody = await up.json();
  assert.equal(up.status, 200, JSON.stringify(upBody));
  userId = upBody.user.id;
  await root.query('update better_auth."user" set "emailVerified"=true where id=$1', [userId]);
  await root.query('delete from better_auth."rateLimit"');
});
after(async () => root.end().catch(() => undefined));

test("S3-02: changing a password must revoke the OTHER live sessions, not just the current one", async () => {
  await root.query('delete from better_auth."rateLimit"');
  const a = cookieOf(await call("/sign-in/email", { email, password }));
  const b = cookieOf(await call("/sign-in/email", { email, password }));
  assert.ok(a && b, "two independent sessions were minted");
  assert.equal((await (await call("/get-session", undefined, b)).json())?.user?.id, userId);

  // Change the password from session A. Better Auth defaults revokeOtherSessions to false.
  const changed = await call("/change-password", { currentPassword: password, newPassword: "Session-Integrity-94!", revokeOtherSessions: true }, a);
  assert.equal(changed.status, 200);

  const afterB = await (await call("/get-session", undefined, b)).json();
  assert.equal(afterB, null, "the other session survived a password change");
  const remaining = await sessionsOf();
  assert.ok(remaining.length <= 1, `expected at most the changing session to survive, ${remaining.length} remain`);
});

test("S3-03: a session cannot be revived by replaying its cookie after sign-out", async () => {
  await root.query('delete from better_auth."rateLimit"');
  const news = "Session-Integrity-94!";
  const c = cookieOf(await call("/sign-in/email", { email, password: news }));
  assert.ok((await (await call("/get-session", undefined, c)).json())?.user?.id);
  await call("/sign-out", {}, c);
  assert.equal(await (await call("/get-session", undefined, c)).json(), null,
    "a signed-out cookie still resolved to a session");
});
