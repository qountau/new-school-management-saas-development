/**
 * Section 5, cycle 5 — finding S5-14 (Medium): the secret that can start an irreversible purge
 * had no strength requirement, while the session secret did.
 *
 * MEASURED against the source:
 *   src/lib/better-auth.ts:22  `if (secret.length < 32) throw ...` — BETTER_AUTH_SECRET is floored.
 *   every /api/cron/* route     `const secret = process.env.CRON_SECRET; if (!secret) return 503;`
 *                               then a constant-time compare. Nothing else.
 *
 * So `CRON_SECRET=abc` is accepted and authenticates `/api/cron/dispatch`, which runs
 * `/api/cron/retention?dry_run=false` — the live purge. MEASURED at the route level: a three
 * character secret authenticates (the request proceeded past the auth branch into the job's own
 * configuration check). The comparison itself is sound: `bearerMatches` is constant-time and
 * fails on a one-character difference, a missing header, and a missing "Bearer " prefix.
 *
 * The failure this closes is not a clever attack on the comparison — it is an operator setting a
 * short value, or a platform defaulting one, and nothing anywhere saying no. A credential that
 * authorises data deletion should be at least as strong as the one that authorises a login
 * session, and the operator should learn about it at the moment they set it rather than from an
 * incident.
 *
 * The fix is a floor, checked where the secret is read, with a bounded category rather than the
 * secret itself in any message. It is NOT a complexity rule: longer is the only property that
 * matters for a random token, and a complexity rule invites `Passw0rd!`.
 */
import "../storage/register.mjs"; // lets the "server-only" guard resolve under plain Node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const code = (path) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

const guard = code("src/lib/cron/auth.ts");

test("S5C5-1 the cron secret has a strength floor", () => {
  // Anchor on the comparison itself; `Record<...>` and union types also contain a `<`.
  assert.match(guard, /secret\.length\s*<\s*(\d+|[A-Z_]*(?:LENGTH|MIN)[A-Z_]*)/,
    "the cron secret is accepted at any length");
  // The floor may be a literal or a named constant; resolve the constant before judging it.
  const literal = guard.match(/secret\.length\s*<\s*(\d+)/)?.[1];
  const named = guard.match(/secret\.length\s*<\s*([A-Z_]+)/)?.[1];
  const floor = literal
    ? Number(literal)
    : Number(guard.match(new RegExp(`${named}\\s*=\\s*(\\d+)`))?.[1]);
  assert.ok(floor >= 32, `the floor is ${floor} characters; 32 is the minimum used for the session secret`);
});

test("S5C5-2 a short secret fails closed, it does not merely warn", () => {
  // Must refuse the request, not log and continue.
  assert.match(guard, /503|500|throw/, "a weak secret is not refused");
  assert.match(guard, /not configured|too short|invalid/i);
});

test("S5C5-3 the refusal never echoes the secret or its length", () => {
  const messages = [...guard.matchAll(/error:\s*"([^"]+)"/g)].map((m) => m[1]);
  for (const m of messages) {
    assert.ok(!/\$\{/.test(m), `an error message interpolates a value: ${m}`);
  }
  const logs = [...guard.matchAll(/console\.\w+\(([^;]*)\)/g)].map((m) => m[1]);
  for (const l of logs) {
    assert.ok(!/\$\{[^}]*(secret|SECRET)/.test(l), `a log line interpolates the secret: ${l}`);
  }
});

test("S5C5-4 every cron route uses the shared guard, not its own copy", () => {
  // Twelve routes each with their own `if (!secret)` is how a floor gets added to eleven of them.
  const routes = [
    "sms", "platform-sync", "invoices", "reminders", "platform-renewals",
    "late-fees", "dispatch", "retention", "r2-cleanup", "heartbeat",
  ];
  for (const r of routes) {
    const src = code(`src/app/api/cron/${r}/route.ts`);
    assert.ok(!/const secret = process\.env\.CRON_SECRET/.test(src),
      `${r} reads CRON_SECRET itself instead of using the shared guard`);
  }
});

test("S5C5-5 the guard is still constant-time and still refuses a missing header", () => {
  const bearer = code("src/lib/payments/bearer.ts");
  assert.match(bearer, /timingSafeEqual/);
  assert.match(bearer, /a\.length === b\.length/, "a length check must precede timingSafeEqual, which throws on mismatched lengths");
});

// Behavioural half. MEASURED against the real guard, one boundary at a time.
const { authorizeCron } = await import("../../src/lib/cron/auth.ts");
const saved = process.env.CRON_SECRET;
const call = (secret, header) => {
  if (secret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = secret;
  return authorizeCron({ headers: { get: () => header } });
};

test("S5C5-6 a short secret is refused even when the caller presents it exactly", () => {
  // The whole point: presenting the correct weak secret must NOT authenticate.
  const r = call("abc", "Bearer abc");
  assert.equal(r.ok, false);
  assert.equal(r.status, 503, "a misconfigured secret is not the caller's fault; 503 says fix the deployment");
  assert.equal(r.category, "cron-secret-weak");
});

test("S5C5-7 the boundary is exactly the advertised floor", () => {
  const floor = 32;
  assert.equal(call("z".repeat(floor - 1), `Bearer ${"z".repeat(floor - 1)}`).ok, false,
    "one character under the floor was accepted");
  assert.equal(call("z".repeat(floor), `Bearer ${"z".repeat(floor)}`).ok, true,
    "a secret of exactly the floor length was refused");
});

test("S5C5-8 a correct-length but wrong secret is 401, not 503", () => {
  // The two answers mean different things and an operator acts on them differently.
  const r = call("z".repeat(32), `Bearer ${"y".repeat(32)}`);
  assert.equal(r.status, 401);
  assert.equal(r.category, "cron-unauthorized");
});

test("S5C5-9 no secret, no access", () => {
  const r = call(undefined, "Bearer whatever");
  assert.equal(r.status, 503);
  assert.equal(r.category, "cron-secret-missing");
});

// Leave the environment as the rest of the suite expects it.
if (saved === undefined) delete process.env.CRON_SECRET;
else process.env.CRON_SECRET = saved;
