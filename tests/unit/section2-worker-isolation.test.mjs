import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// S2-024: a background job must not let an UNRELATED failure abort the work that
// actually matters. S2-021 and S2-022 fixed this inside SQL (one school's late-fee
// error aborting the sweep for every later school). The same class existed at the
// route level here: settlement-token cleanup is housekeeping, but its failure
// returned 500 and skipped reconciliation entirely -- leaving pending settlements
// unreconciled because a lock or a transient error hit the token table.
//
// Source-level assertions are used because the route needs a live DB, a provider
// config and a cron secret; the property under test is structural (which failure
// is fatal), not data-dependent.

const platformSync = readFileSync("src/app/api/cron/platform-sync/route.ts", "utf8");

const bodyOf = (src, marker) => {
  const at = src.indexOf(marker);
  assert.ok(at > 0, `expected to find ${marker}`);
  // take a generous slice; these are small route handlers
  return src.slice(at, at + 4000);
};

test("a settlement-token cleanup failure does NOT abort platform reconciliation", () => {
  const body = bodyOf(platformSync, "export async function GET");

  // The cleanup must be wrapped in its own try/catch...
  const cleanupAt = body.indexOf("cleanup_settlement_tokens");
  assert.ok(cleanupAt > 0, "cleanup is still invoked");
  const before = body.slice(0, cleanupAt);
  const tryAt = before.lastIndexOf("try {");
  assert.ok(tryAt > 0, "cleanup is wrapped in a try block");

  // ...and its catch must NOT return a 500 response.
  const afterCleanup = body.slice(cleanupAt);
  const catchAt = afterCleanup.indexOf("catch");
  assert.ok(catchAt > 0, "the cleanup try has a catch");
  const catchBlock = afterCleanup.slice(catchAt, catchAt + 400);
  assert.doesNotMatch(catchBlock, /return NextResponse\.json\([^)]*status:\s*500/,
    "a cleanup failure must not fail the request and skip reconciliation");
  assert.doesNotMatch(catchBlock, /return NextResponse\.json/,
    "cleanup failure should fall through to reconciliation, not return early");

  // The failure is still reported, never silently swallowed (the sibling
  // regression: `.catch(() => undefined)` hid it entirely).
  assert.match(catchBlock, /logWorkerFailure/, "the cleanup failure is still logged");
});

test("cleanup failure is surfaced in the run tally rather than hidden", () => {
  const body = bodyOf(platformSync, "export async function GET");
  assert.match(body, /cleanup_failed\s*:\s*!cleanupOk/,
    "operators can see that housekeeping failed even though reconciliation ran");
});

test("reconciliation stays per-order contained", () => {
  const body = bodyOf(platformSync, "export async function GET");
  // One bad order must not stop the rest of the batch: the call to
  // reconcilePlatformOrder has to sit inside a try/catch.
  const callAt = body.indexOf("reconcilePlatformOrder(");
  assert.ok(callAt > 0, "orders are reconciled");
  const before = body.slice(0, callAt);
  assert.ok(before.lastIndexOf("try {") > 0, "each reconciliation is wrapped in a try block");
});
