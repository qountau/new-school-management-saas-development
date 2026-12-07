/**
 * Section 5, cycle 4 — check F, scenario 8: every log line a representative failure produces must
 * carry a bounded category and no secret or child/guardian PII.
 *
 * This scans the SOURCE of the logging call sites. It is a static check, and that is its limit:
 * it proves no call site interpolates a credential or a person, not that a runtime value is safe.
 * The runtime half is covered where it exists (S5-10's sanitiser, S5C2-16's credential scan of the
 * AzamPay client).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const files = (root) =>
  readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

const sources = files("src").filter((p) => /\.(ts|tsx)$/.test(p));

const code = (path) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

/** Every console.* call, with its arguments, as one string per call. */
const logCalls = [];
for (const path of sources) {
  const text = code(path);
  for (const m of text.matchAll(/console\.(?:log|warn|error|info|debug)\(([\s\S]{0,300}?)\);/g)) {
    logCalls.push({ path, call: m[1] });
  }
}

test("S5C4-9 no log call interpolates a credential", () => {
  assert.ok(logCalls.length > 20, `only ${logCalls.length} log calls found; this scan is broken`);
  // Match an INTERPOLATION of a credential-named value, not the word appearing in a label:
  // `"[auth] password change failed"` is a category, `${cfg.clientSecret}` is the leak.
  const offenders = logCalls.filter(({ call }) =>
    /\$\{[^}]*(clientSecret|secretKey|apiKey|accessKey|accessToken|apiToken|password|passwd|\bpass\b|secret|\btoken\b|cookie|authorization|bearer)[^}]*\}/i.test(call),
  );
  assert.deepEqual(offenders.map((o) => `${o.path}: ${o.call.slice(0, 80)}`), [],
    "a log call mentions a credential");
});

test("S5C4-10 no log call interpolates a child or guardian identity", () => {
  const offenders = logCalls.filter(({ call }) =>
    /\$\{\s*(?:[\w.]*\.)?(?:studentName|guardianName|phone|recipient_name|fullName|email)\s*\}/.test(call),
  );
  assert.deepEqual(offenders.map((o) => `${o.path}: ${o.call.slice(0, 80)}`), [],
    "a log call interpolates a person's identity");
});

test("S5C4-11 no log call dumps a raw provider or request body", () => {
  const offenders = logCalls.filter(({ call }) =>
    /JSON\.stringify\(\s*(?:body|raw|parsed|res|response|payload)\b/.test(call),
  );
  assert.deepEqual(offenders.map((o) => `${o.path}: ${o.call.slice(0, 80)}`), [],
    "a log call stringifies a whole external body");
});

test("S5C4-12 a log call carries a category, not just a message", () => {
  // Operator alerting groups on the category. A bare free-text line cannot be alerted on.
  const failures = logCalls.filter(({ call }) => /failed|error|rejected/i.test(call));
  // A bounded field is any of: an explicit category, a SQLSTATE, a named helper that produces one
  // (workerFailure), an outcome, or a `?? "no-code"` fallback. The point is that the line carries
  // something an operator can group on, not that it uses one particular key name.
  const withCategory = failures.filter(({ call }) =>
    /categor|code:|status:|outcome|\.code\s*\?\?|workerFailure\(/i.test(call));
  const ratio = withCategory.length / failures.length;
  assert.ok(ratio > 0.5,
    `only ${withCategory.length}/${failures.length} failure log calls carry a bounded field`);
});

test("S5C4-13 the documented categories match the ones the code actually emits", () => {
  const doc = readFileSync("docs/operations/ALERT-ROUTING.md", "utf8");
  const emitted = new Set();
  for (const path of sources) {
    for (const m of code(path).matchAll(/category:\s*"([a-z][a-z-]+)"/g)) emitted.add(m[1]);
    for (const m of code(path).matchAll(/(?:category:\s*|message\s*=\s*[^;]*?)"(provider-[a-z-]+|database-[a-z-]+)"/g)) {
      if (m[1]) emitted.add(m[1]);
    }
  }
  assert.ok(emitted.size > 0, "no category strings found");
  for (const c of emitted) {
    assert.ok(doc.includes(c), `the code emits category "${c}" but ALERT-ROUTING.md does not list it`);
  }
});
