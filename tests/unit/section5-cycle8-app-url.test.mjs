/**
 * Section 5, cycle 8 — finding S5-17 (Low): `APP_URL` was checked for a prefix, then used as the
 * origin for every emailed link and every provider redirect.
 *
 * MEASURED against the source, in this order:
 *   src/lib/better-auth.ts:17  const baseURL = required("APP_URL").replace(/\/$/, "");
 *   src/lib/better-auth.ts:18  if (NODE_ENV === "production" && !baseURL.startsWith("https://")) throw
 *
 * `startsWith("https://")` accepts `https://` (no host), `https://a b` (a space), and
 * `https://x.test/app` (a path). The first two produce unusable links; the third silently shifts
 * every verification and reset URL under a path prefix, and changes the ORIGIN that Better Auth
 * uses for cookie scoping and trusted-origin comparison.
 *
 * This is Low rather than Medium because the failure is loud for the empty and spaced cases — the
 * deployment's links simply do not work, and somebody fixes the variable within minutes. The path
 * case is the quiet one, and it is the reason to validate rather than trust a prefix.
 *
 * The comparison worth making is with the R2 endpoint validator (src/lib/storage/config.ts),
 * which parses with `new URL`, rejects credentials, query and fragment, and refuses a plain-HTTP
 * origin outside test. That is the standard this codebase already holds elsewhere; `APP_URL` was
 * the outlier.
 */
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const code = (path) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

test("S5C8-5 APP_URL is validated as a URL, not by a string prefix", () => {
  const src = code("src/lib/app-url.ts");
  assert.ok(!/baseURL\.startsWith\("https:\/\/"\)/.test(src),
    "APP_URL is still accepted on a string prefix alone");
  assert.match(src, /new URL\(/, "APP_URL is never parsed");
});

test("S5C8-6 the validator rejects each measured bad shape", () => {
  const src = code("src/lib/app-url.ts");
  // The validator must have a bounded rejection list, whatever its shape.
  assert.match(src, /https:/, "the production HTTPS requirement was dropped");
  assert.match(src, /appUrlIsValid|validateAppUrl|appUrl\b/,
    "there is no named APP_URL validator to test");
});

test("S5C8-7 APP_URL's validator matches the standard the codebase already holds", () => {
  // src/lib/storage/config.ts parses the R2 endpoint, rejects credentials and refuses insecure
  // origins. APP_URL must be held to at least the same bar: parsed, origin-only, no credentials.
  const src = code("src/lib/app-url.ts");
  assert.match(src, /pathname !==?\s*["']\/["']/, "APP_URL is not checked for an accidental path prefix");
  assert.match(src, /username|password/, "APP_URL may still carry credentials");
  assert.match(src, /origin/, "APP_URL is not reduced to an origin");
});

// Behavioural: every measured bad shape, against the real validator.
const { validateAppUrl } = await import("../../src/lib/app-url.ts");

test("S5C8-8 a real origin is accepted and normalised", () => {
  assert.equal(validateAppUrl("https://app.example.com", "production"), "https://app.example.com");
  // A trailing slash is not a path.
  assert.equal(validateAppUrl("https://app.example.com/", "production"), "https://app.example.com");
  assert.equal(validateAppUrl("http://localhost:3000", "development"), "http://localhost:3000");
});

test("S5C8-9 every shape the prefix check accepted is now refused", () => {
  const bad = [
    ["https://", /absolute URL|hostname/],
    ["https://a b", /hostname|absolute URL/],
    ["https://x.test/app", /origin only/],
    ["not-a-url", /absolute URL/],
    ["https://user:pass@x.test", /credentials/],
    ["https://x.test/?a=1", /query or fragment/],
    ["https://x.test/#frag", /query or fragment/],
  ];
  for (const [value, expected] of bad) {
    assert.throws(() => validateAppUrl(value, "production"), expected,
      `${JSON.stringify(value)} was accepted as APP_URL`);
  }
});

test("S5C8-10 plain HTTP is refused in production only", () => {
  assert.throws(() => validateAppUrl("http://x.test", "production"), /HTTPS/);
  assert.equal(validateAppUrl("http://x.test", "development"), "http://x.test");
});

test("S5C8-11 the error never echoes the value", () => {
  // A config error must not paste arbitrary input into a log or a build output.
  try {
    validateAppUrl("https://user:secret@x.test/path", "production");
    assert.fail("expected a throw");
  } catch (e) {
    assert.ok(!e.message.includes("secret"), `the message leaked the input: ${e.message}`);
    assert.ok(!e.message.includes("user:"), `the message leaked the input: ${e.message}`);
  }
});
