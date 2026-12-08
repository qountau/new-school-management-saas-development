/**
 * Section 5, cycle 3 — finding S5-10 (Medium): the unpaid-checkout endpoint returned the payment
 * provider's raw message to the browser.
 *
 * MEASURED before the fix: `apiCall` built its error from the provider's own body —
 *   const msg = typeof parsed.message === "string" ? parsed.message : `HTTP ${res.status}`;
 *   throw new AzamPayError(msg, String(res.status), res.status);
 * and the checkout route returned it verbatim —
 *   return NextResponse.json({ ok: false, error: e.message, code: e.code }, { status: 400 });
 * A probe reproduced the exact path end to end: a provider body of
 * "Account <255712345678> is blocked; ref=SECRET-REF-9f2" reached the HTTP response unchanged.
 *
 * Two problems, one obvious and one not:
 *   1. The provider's text is an information-disclosure channel on an unauthenticated-ish surface
 *      (a signed-in parent, but the body is shown in a browser). It can carry payer MSISDNs,
 *      account states, provider reference numbers and internal identifiers that this system
 *      never chose to publish.
 *   2. Worse for support: the shipped code MATCHED ON THAT TEXT
 *      (`errMsg.includes("Invalid phone")`) to decide whether an order was rejected or
 *      uncertain. A provider rewording its messages would silently turn a definite rejection into
 *      an "uncertain" order, which keeps a payer's reservation alive forever. Control flow that
 *      depends on a vendor's prose is not a contract.
 *
 * NOT VERIFIED, and deliberately not invented: AzamPay's documented error codes. The codebase has
 * no authoritative fixture for them, so the fix classifies by HTTP status and keyword-match scope
 * instead of pretending to know a code list.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const client = readFileSync("src/lib/payments/azampay/client.ts", "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");
const route = readFileSync("src/app/api/payments/platform/checkout/route.ts", "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

test("S5C3-9 the provider's message is never the error text a caller can see", () => {
  // The client may keep the provider text for the log, but the message must not BE it.
  const throwLines = [...client.matchAll(/new AzamPayError\(([^;]*?),/g)].map((m) => m[1]);
  assert.ok(throwLines.length > 0, "no AzamPayError throws found; this scan is broken");
  for (const arg of throwLines) {
    assert.ok(!/parsed\.message/.test(arg),
      `an AzamPayError is constructed from the provider's own text: ${arg}`);
  }
});

test("S5C3-10 provider error text is bounded and scrubbed before it is kept anywhere", () => {
  assert.match(client, /providerMessage|sanitiz/i,
    "the provider text is not demonstrably sanitised before being stored");
  // A bound matters: an error body is attacker-adjacent input.
  assert.match(client, /slice\(0,\s*\d+\)|substring\(0,\s*\d+\)/,
    "provider text is kept without a length bound");
});

test("S5C3-11 the checkout route never echoes an error message to the client", () => {
  const responses = [...route.matchAll(/NextResponse\.json\(\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(responses.length > 0, "no JSON responses found; this scan is broken");
  for (const body of responses) {
    assert.ok(!/\berror:\s*(e|azErr|err)\.message/.test(body),
      `a response body carries a raw exception message: ${body.trim()}`);
    assert.ok(!/\berror:\s*errMsg\b/.test(body), "a response body carries the provider message");
  }
});

test("S5C3-12 rejection-versus-uncertain is decided by status and codes, not by prose", () => {
  // The old decision was `errMsg.includes("Invalid phone")`. Matching on evidence is fine;
  // matching on a vendor's wording is not, because it is not versioned with this code.
  assert.ok(!/errMsg\.includes\(/.test(route),
    "the checkout still classifies failures by searching the provider's message text");
});

test("S5C3-13 a provider failure keeps the outcome distinguishable", () => {
  // The order must still be recorded as rejected vs uncertain; the fix must not collapse them
  // into one bucket, because "uncertain" keeps the payer's slot reserved on purpose.
  assert.match(route, /"rejected"/);
  assert.match(route, /"uncertain"/);
  assert.match(route, /category:\s*"provider-[\w-]+"/,
    "no bounded error category is produced for the log");
});

// Behavioural half: the scrubber itself. A sanitiser that does not sanitise is worse than none,
// because it licenses the belief that the text is safe to keep.
const { sanitizeProviderMessage } = await import("../../src/lib/payments/azampay/client.ts");

test("S5C3-14 the sanitiser removes payer numbers and reference tokens", () => {
  const out = sanitizeProviderMessage(
    "Account 255712345678 is blocked; ref 8f14e45f-ceea-467a-9c1e-1b7c2a3d4e5f; call 0712000123",
  );
  assert.ok(out, "the sanitiser dropped the message entirely");
  for (const leak of ["255712345678", "8f14e45f-ceea", "0123456789", "0712000123"]) {
    assert.ok(!out.includes(leak), `the sanitiser left ${leak} in: ${out}`);
  }
  assert.match(out, /blocked/, "the sanitised text should still say what happened");
});

test("S5C3-15 the sanitiser bounds length and collapses control characters", () => {
  const out = sanitizeProviderMessage("x".repeat(5_000));
  assert.ok(out && out.length <= 200, `unbounded output: ${out?.length}`);

  const multi = sanitizeProviderMessage("line one\nline two\r\nline three\tend");
  assert.ok(multi && !/[\r\n\t]/.test(multi), "newlines survive, so a log line can be forged");

  assert.equal(sanitizeProviderMessage(undefined), undefined);
  assert.equal(sanitizeProviderMessage(42), undefined);
  assert.equal(sanitizeProviderMessage("   "), undefined);
});
