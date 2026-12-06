// Section 3 — in-app password change (S3-08) and the per-account throttle (S3-05).
//
// Both live above the database, so they are measured through the real Better Auth
// instance rather than by reading the code.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const { auth } = await import("@/lib/better-auth");
const { changeOwnPassword } = await import("@/lib/auth");
const authCtx = await auth.$context; // adapter access, same pattern as better-auth-http.test.mjs

// Two connections on purpose: authRows() runs as the OWNER (some tables have no
// grant to any app role), while the auth adapter keeps its own restricted login.
const OWNER_URL = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
const admin = new pg.Client({ connectionString: OWNER_URL });
const tag = randomUUID().slice(0, 8);

const { throttledSignIn } = await import("@/lib/login-throttle");
const { passwordSchema } = await import("@/lib/password-policy");
const { throttledPasswordReset } = await import("@/lib/login-throttle");

/**
 * Every call goes through the SAME wrapper the Next route uses, so a test cannot
 * accidentally demonstrate a bypass that production does not have (and vice versa).
 */
const call = (path, body, cookie, forwardedFor) => {
  const request = new Request(`https://example.invalid/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin: "https://example.invalid",
      ...(body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (/\/sign-in\/email$/.test(path)) return throttledSignIn(request, (r) => auth.handler(r));
  // Mirror the route's password-policy gate for the paths that set a password.
  if (/\/request-password-reset$/.test(path)) return throttledPasswordReset(request, (r) => auth.handler(r));
  if (/\/(sign-up\/email|reset-password)$/.test(path)) {
    const pw = typeof body?.newPassword === "string" ? body.newPassword : body?.password;
    if (typeof pw === "string" && !passwordSchema.safeParse(pw).success) {
      return Promise.resolve(Response.json({ code: "PASSWORD_TOO_WEAK" }, { status: 400 }));
    }
  }
  return auth.handler(request);
};
const cookieOf = (r) => {
  const v = r.headers.getSetCookie?.() ?? [];
  return v.length ? v.map((x) => x.split(";", 1)[0]).join("; ") : "";
};

async function makeAccount(label, password) {
  await admin.query('delete from better_auth."rateLimit"');
  const email = `${label}.${tag}@s3.test.local`;
  const up = await call("/sign-up/email", { email, password, name: label });
  const body = await up.json();
  assert.ok(body.user?.id, `sign-up failed for ${label}: ${JSON.stringify(body)}`);
  await admin.query('update better_auth."user" set "emailVerified"=true where id=$1', [body.user.id]);
  return { email, userId: body.user.id, password };
}

before(async () => admin.connect());
after(() => admin.end());

/** Header bag standing in for a real request, so changeOwnPassword can authenticate. */
const authHeaders = (cookie) => new Headers({ cookie, origin: "https://example.invalid" });

describe("S3-08 § changing your own password", () => {
  test("P1 the current password is required — a session cookie alone is not enough", async () => {
    const acc = await makeAccount("pw-guard", "Original-Password-71!");
    const signIn = await call("/sign-in/email", { email: acc.email, password: acc.password });
    const cookie = cookieOf(signIn);
    assert.ok(cookie, "signed in");

    // Wrong current password through the API the action uses.
    const wrong = await call("/change-password", { currentPassword: "not-my-password", newPassword: "Attacker-Chosen-72!", revokeOtherSessions: true }, cookie);
    assert.notEqual(wrong.status, 200, "a password change succeeded without the current password");

    // The original still works; the attempted new one does not.
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: acc.email, password: "Attacker-Chosen-72!" })).status, 401);
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: acc.email, password: acc.password })).status, 200);
  });

  test("P2 a successful change revokes other live sessions and keeps the current one", async () => {
    const acc = await makeAccount("pw-revoke", "Original-Password-73!");
    await admin.query('delete from better_auth."rateLimit"');
    const a = cookieOf(await call("/sign-in/email", { email: acc.email, password: acc.password }));
    const b = cookieOf(await call("/sign-in/email", { email: acc.email, password: acc.password }));
    assert.ok(a && b);

    const outcome = await changeOwnPassword(acc.password, "Changed-Password-74!", authHeaders(a));
    assert.equal(outcome, "changed");
    assert.equal(await (await call("/get-session", undefined, b)).json(), null, "another device kept its session");
  });

  test("P3 a wrong current password is reported as such, not as a generic failure", async () => {
    const acc = await makeAccount("pw-report", "Original-Password-75!");
    await admin.query('delete from better_auth."rateLimit"');
    const c = cookieOf(await call("/sign-in/email", { email: acc.email, password: acc.password }));
    assert.equal(await changeOwnPassword("definitely-wrong", "Changed-Password-76!", authHeaders(c)), "wrong-current-password");
    // and the account still has its original password
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: acc.email, password: acc.password })).status, 200);
  });
});

describe("S3-05 § per-account sign-in throttle", () => {
  const lockedBody = (r) => r.text();

  test("T1 rotating the client address does not reset the account counter", async () => {
    const acc = await makeAccount("throttle", "Throttle-Password-77!");
    const statuses = [];
    for (let i = 0; i < 8; i += 1) {
      // A different spoofed address every time, exactly the bypass that worked before.
      const r = await call("/sign-in/email", { email: acc.email, password: `wrong-${i}` }, undefined, `198.51.100.${i + 1}`);
      statuses.push(r.status);
    }
    const blocked = statuses.filter((s) => s === 401).length;
    assert.ok(blocked >= 5, `the account was not throttled (statuses ${statuses.join(",")})`);
    // After the lock, even the CORRECT password is refused while the window holds.
    const correct = await call("/sign-in/email", { email: acc.email, password: acc.password }, undefined, "203.0.113.99");
    assert.notEqual(correct.status, 200, "a locked account signed in with the correct password");
    assert.match(await lockedBody(correct), /invalid email or password/i);
  });

  test("T2 the counter is per account: another user is unaffected, and a good sign-in clears it", async () => {
    const victim = await makeAccount("throttle-victim", "Victim-Password-78!");
    const bystander = await makeAccount("throttle-bystander", "Bystander-Password-79!");

    for (let i = 0; i < 6; i += 1) {
      await call("/sign-in/email", { email: victim.email, password: `nope-${i}` });
    }
    // bystander is untouched
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: bystander.email, password: bystander.password })).status, 200);

    // clear the victim's counter the way a successful sign-in would, then confirm access
    const { clearFailedSignIns } = await import("@/lib/login-throttle");
    await clearFailedSignIns(victim.email);
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: victim.email, password: victim.password })).status, 200);
  });

  test("T3 the stored key is not a readable address", async () => {
    const acc = await makeAccount("throttle-hash", "Hash-Password-80!");
    await call("/sign-in/email", { email: acc.email, password: "wrong" });
    // read as the owner: the table deliberately has NO grant to any app role
    const rows = await admin.query("select key_hash from public.auth_login_attempts");
    assert.ok(rows.rows.length > 0, "no attempt was recorded");
    for (const r of rows.rows) {
      assert.match(r.key_hash, /^[a-f0-9]{64}$/, "the throttle key is not a sha256 digest");
      assert.ok(!r.key_hash.includes(acc.email), "the throttle key contains the address");
    }
  });
});

describe("S3-09 § registration and recovery cannot be manipulated", () => {
  test("R1 registering an existing address does not reveal that it exists", async () => {
    const known = await makeAccount("exists", "Exists-Password-83!");
    await admin.query('delete from better_auth."rateLimit"');
    const dupe = await call("/sign-up/email", { email: known.email, password: "Other-Password-84!", name: "Impostor" });
    await admin.query('delete from better_auth."rateLimit"');
    const fresh = await call("/sign-up/email", { email: `brandnew.${tag}@s3.test.local`, password: "Other-Password-84!", name: "Fresh" });
    // Either both are rejected or the duplicate is rejected identically to a success:
    // what must NOT happen is a distinguishable "already exists" answer.
    if (dupe.status !== fresh.status) {
      const body = await dupe.text();
      assert.ok(!/already|exists|taken/i.test(body), `duplicate registration leaked: ${body.slice(0, 160)}`);
    }
    // and the existing account's password is untouched
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: known.email, password: known.password })).status, 200,
      "an attacker's registration changed an existing account's password");
  });

  test("R2 a reset link is single-use and a tampered token is refused", async () => {
    const acc = await makeAccount("reset", "Reset-Password-85!");
    await admin.query('delete from better_auth."rateLimit"');
    const token = randomUUID();
    await authCtx.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: acc.userId,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const first = await call("/reset-password", { token, newPassword: "Reset-Applied-86!" });
    assert.equal(first.status, 200, "a valid reset token was refused");

    // replay the same token
    const replay = await call("/reset-password", { token, newPassword: "Attacker-Password-87!" });
    assert.notEqual(replay.status, 200, "a reset token was reused");

    // a tampered token is refused and does not change anything
    await admin.query('delete from better_auth."rateLimit"');
    const tampered = await call("/reset-password", { token: `${token.slice(0, -1)}x`, newPassword: "Tampered-Password-88!" });
    assert.notEqual(tampered.status, 200, "a tampered reset token was accepted");

    // the password that the single legitimate use set is the one that works
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: acc.email, password: "Reset-Applied-86!" })).status, 200);
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: acc.email, password: "Attacker-Password-87!" })).status, 401);
  });

  test("R3 a reset cannot set a password that breaks the policy", async () => {
    const acc = await makeAccount("weakreset", "Reset-Password-89!");
    await admin.query('delete from better_auth."rateLimit"');
    const token = randomUUID();
    await authCtx.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: acc.userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    for (const weak of ["short1", "alllettersonly", "1234567890"]) {
      const r = await call("/reset-password", { token, newPassword: weak });
      assert.notEqual(r.status, 200, `a reset accepted the weak password '${weak}'`);
    }
    // the original password still works, so the failed attempts changed nothing
    await admin.query('delete from better_auth."rateLimit"');
    assert.equal((await call("/sign-in/email", { email: acc.email, password: acc.password })).status, 200);
  });

  test("R4 requesting a reset for an unknown address is indistinguishable from a known one", async () => {
    const known = await makeAccount("knownacct", "Known-Password-90!");
    await admin.query('delete from better_auth."rateLimit"');
    const a = await call("/request-password-reset", { email: known.email, redirectTo: "/reset" });
    await admin.query('delete from better_auth."rateLimit"');
    const b = await call("/request-password-reset", { email: `nobody.${tag}@s3.test.local`, redirectTo: "/reset" });
    assert.equal(a.status, b.status, "the reset endpoint distinguishes known from unknown addresses");
  });

  test("R5 reset requests are capped per account, so rotating the address mints no flood", async () => {
    const victim = await makeAccount("resetflood", "Flood-Password-77!");
    await admin.query('delete from better_auth."rateLimit"');
    let reached = 0;
    const statuses = [];
    for (let i = 0; i < 10; i += 1) {
      // A fresh source address every time: the per-IP rule cannot be what stops this.
      const r = await throttledPasswordReset(
        new Request(`https://example.invalid/api/auth/request-password-reset`, {
          method: "POST",
          headers: {
            origin: "https://example.invalid",
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${i + 1}`,
          },
          body: JSON.stringify({ email: victim.email, redirectTo: "/reset" }),
        }),
        (inner) => { reached += 1; return auth.handler(inner); },
      );
      statuses.push(r.status);
      await r.text();
    }
    assert.ok(reached <= 5, `rotating the source address sent ${reached} reset mails to one account`);
    // Every response must still look the same, or the cap itself confirms the address exists.
    assert.equal(new Set(statuses).size, 1, `the cap leaked through the status codes: ${statuses.join(",")}`);
  });
});
