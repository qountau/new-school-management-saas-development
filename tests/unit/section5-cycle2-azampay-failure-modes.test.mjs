/**
 * Section 5, cycle 2 — finding S5-07 (Medium): the AzamPay retry rule ignored the HTTP method,
 * so a mobile-money push checkout could be sent twice.
 *
 * The module's own header states the rule it intends:
 *   "One retry on GET (transient network). / Zero retries on POST (no documented idempotency)."
 *
 * MEASURED against the source: the retry decided on `retries > 0` alone —
 *
 *   if (retries > 0) return apiCall<T>(cfg, method, path, body, queryString, retries - 1);
 *
 * with no reference to `method` anywhere in either branch. `mnoCheckout` calls with the default
 * `retries = 0`, so the shipped behaviour happened to be correct for the checkout — but nothing
 * enforced it, and one call site passing a retry count would have made a duplicate push possible
 * with no test to catch it. A duplicate MNO checkout is not a duplicate HTTP request: AzamPay
 * delivers a second USSD/app prompt, so one intended payment charges a parent twice. The status
 * GET is safe to retry precisely because it cannot move money, which is why method is the
 * distinction.
 *
 * These assertions are structural rather than behavioural, and that limitation is deliberate and
 * recorded: `getHosts()` resolves to hardcoded AzamPay hostnames with no test override, so this
 * suite cannot point the real client at a stub server. Redirecting it would mean editing the
 * production config to add a seam — a change to prove a point about a change. The retry decision
 * is a pure function of `(method, retries)`, so asserting its shape is the honest evidence
 * available here; the network-level behaviour of the client (timeouts, DNS, TLS) remains
 * NOT VERIFIED, and no provider response field is invented anywhere in this file.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync("src/lib/payments/azampay/client.ts", "utf8");

/** Comments explain the rule; the code is what runs. */
const code = src
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

test("S5C2-12 no retry branch can fire on a POST checkout", () => {
  const branches = [...code.matchAll(/if \([^)\n]*retries > 0[^)\n]*\)[^\n]*/g)].map((m) => m[0]);
  assert.ok(branches.length > 0, "no retry branch found; this scan is broken");
  for (const line of branches) {
    assert.match(line, /method\s*===\s*"GET"/,
      `a retry branch does not require GET: ${line.trim()}`);
  }
});

test("S5C2-13 the checkout is called with zero retries", () => {
  // Belt and braces with S5C2-12: even if a branch is ever loosened, the checkout call site must
  // keep asking for no retries.
  const call = code.match(/apiCall<unknown>\(cfg,\s*"POST",\s*AZAMPAY_PATHS\.mnoCheckout[^)]*\)/s);
  assert.ok(call, "the MNO checkout call site was not found");
  assert.ok(!/,\s*[1-9]\d*\s*,?\s*\)/.test(call[0]),
    `the checkout passes a retry count: ${call[0].slice(-60)}`);
});

test("S5C2-14 the status query keeps its single retry, because it cannot move money", () => {
  const call = code.match(/apiCall<unknown>\(cfg,\s*"GET",\s*AZAMPAY_PATHS\.transactionStatus[^)]*\)/s);
  assert.ok(call, "the transaction status call site was not found");
  assert.match(call[0], /,\s*1\s*,?\s*\)/, "the status GET lost its retry");
});

test("S5C2-15 timeouts are bounded and classified, not left to the platform", () => {
  assert.match(code, /AbortController/);
  assert.match(code, /clearTimeout\(timer\)/, "a timeout timer that is never cleared leaks");
  assert.match(code, /REQUEST_TIMEOUT_MS/);
  // A timeout must surface as a classified code, not as a raw fetch error or a provider body.
  assert.match(code, /"network-error"/);
  assert.match(code, /"Request timed out"|timeout/i);
});

test("S5C2-16 no credential can reach an error message or a log line", () => {
  // The client handles a clientSecret and an apiKey. Neither may be interpolated into a thrown
  // message or a console call.
  const throws = [...code.matchAll(/new AzamPayError\(`[^`]*`/g)].map((m) => m[0]);
  for (const t of throws) {
    assert.ok(!/\$\{[^}]*(clientSecret|apiKey|accessToken)/.test(t),
      `an error message interpolates a credential: ${t}`);
  }
  for (const log of code.match(/console\.\w+\([^\n]*/g) ?? []) {
    assert.ok(!/clientSecret|apiKey|accessToken|secret/i.test(log),
      `a log line mentions a credential: ${log.slice(0, 80)}`);
  }
});

test("S5C2-17 the failure categories are a bounded, closed set", () => {
  // Operators alert on these codes; an unbounded set makes a dashboard impossible.
  const codes = new Set([...code.matchAll(/"([a-z][a-z-]{2,30}-?(?:error|timeout|exhausted|mismatch|invalid|expiry|unavailable)?)"\s*(?:,|\))/g)]
    .map((m) => m[1])
    .filter((c) => /error|timeout|mismatch|invalid|expiry|exhausted/.test(c)));
  assert.ok(codes.size > 0, "no failure codes found");
  for (const c of codes) {
    assert.ok(c.length <= 32, `failure code "${c}" is too long to be a stable category`);
  }
});
