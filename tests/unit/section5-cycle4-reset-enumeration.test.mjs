/**
 * Section 5, cycle 4 — finding S5-12 (Medium): a mail outage turns the password-reset form into
 * an account-existence oracle.
 *
 * MEASURED from the source, three files:
 *   src/lib/auth.ts:94  requestPasswordReset catches EVERY error, including a send failure, and
 *                       returns `{accepted:false, delivery:"failed"}`. Its own comment above the
 *                       helper says the response must always be the same.
 *   src/app/(auth)/reset/actions.ts:19
 *                       `if (delivery.delivery==="failed") return failed("err.generic");`
 *   src/lib/i18n/en.ts  the success message is "If that email has an account, a reset link has
 *                       been created."
 *
 * So the form only ever takes the failure branch when the address HAS an account: Better Auth
 * resolves the user, asks the mailer to send, and the mailer throws. For an address with no
 * account there is nothing to send, no throw, and the success message. A caller who can make SMTP
 * fail — a blocked port, an expired credential, an outage, or simply hammering the form until the
 * provider rate-limits — learns exactly which addresses are registered.
 *
 * That is the finding. It matters more than a typical leak because the failure is CAUSED by a
 * dependency outage, which is precisely when nobody is watching and when an attacker has the
 * least competition for rate-limited SMTP capacity.
 *
 * The fix makes the user-visible answer depend on the REQUEST, not on the delivery outcome: the
 * caller always gets the neutral message, the delivery failure is logged as a category for the
 * operator, and the operator is told through the log rather than through the form.
 *
 * NOT VERIFIED: whether the mail provider would actually let an unauthenticated caller induce a
 * failure. The leak does not need one — an ordinary outage is enough — so the test asserts the
 * control flow, which is what this repository owns.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const code = (path) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

const action = code("src/app/(auth)/reset/actions.ts");
const auth = code("src/lib/auth.ts");

test("S5C4-1 the reset form never branches on the delivery outcome", () => {
  // Any condition on `delivery` in the action is the oracle.
  assert.ok(!/delivery\s*[!=]==\s*"failed"/.test(action),
    "the reset action still returns a different message when delivery fails, which is exactly when the address has an account");
  assert.ok(!/delivery\.delivery/.test(action),
    "the reset action still inspects the delivery result");
});

test("S5C4-2 the reset form returns the same message for every well-formed request", () => {
  const returns = [...action.matchAll(/return (done|failed|state)\(([^)]*)\)/g)].map((m) => m[2]);
  const inRequestReset = action.slice(
    action.indexOf("export async function requestReset"),
    action.indexOf("const confirmSchema"),
  );
  const outcomes = [...inRequestReset.matchAll(/return\s+(done|failed)\(\s*"([^"]+)"/g)].map((m) => m[2]);
  assert.ok(outcomes.length > 0, "no user-visible outcomes found; this scan is broken");
  const unique = new Set(outcomes);
  assert.equal(unique.size, 1,
    `the form can answer with ${unique.size} different messages (${[...unique].join(", ")}), so the two branches are tellable apart`);
  assert.ok(returns, "unused");
});

test("S5C4-3 a delivery failure is still recorded for the operator", () => {
  // The fix must not silence the failure — only stop showing it to the caller.
  assert.match(auth, /password-reset delivery failed/);
  assert.match(auth, /category/);
  // And the caller-facing result must not carry provider detail.
  const fn = auth.slice(auth.indexOf("export async function requestPasswordReset"));
  assert.ok(!/detail/.test(fn.slice(fn.indexOf("return"), fn.indexOf("}", fn.indexOf("return")))),
    "the returned result carries a failure detail that a caller could read");
});

test("S5C4-4 the neutral message is the documented one, and stays neutral", () => {
  const en = readFileSync("src/lib/i18n/en.ts", "utf8");
  const sw = readFileSync("src/lib/i18n/sw.ts", "utf8");
  const line = en.match(/"(auth\.resetSent)":\s*"([^"]+)"/)?.[2] ?? "";
  assert.ok(/if that email has an account/i.test(line),
    `the reset message no longer reads as conditional: "${line}"`);
  assert.match(sw, /Kama barua pepe hiyo ina akaunti/i, "the Swahili message lost its neutral wording");
});
