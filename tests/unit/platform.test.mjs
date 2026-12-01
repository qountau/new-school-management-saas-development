import assert from "node:assert/strict";
import { test } from "node:test";
import { bearerMatches } from "../../src/lib/payments/bearer.ts";
import { TRANSITIONS, accessState, transitionLabel } from "../../src/lib/platform.ts";

test("bearer token comparison is exact and never throws on length mismatch", () => {
  assert.equal(bearerMatches("Bearer s3cret", "s3cret"), true);
  assert.equal(bearerMatches("  Bearer s3cret ", "s3cret"), true);
  assert.equal(bearerMatches("Bearer s3cre", "s3cret"), false);
  assert.equal(bearerMatches("Bearer s3cret-and-more", "s3cret"), false);
  assert.equal(bearerMatches(null, "s3cret"), false);
});

test("status transitions: closed schools can only be restored to suspended", () => {
  assert.deepEqual(TRANSITIONS.closed, ["suspended"]);
  assert.ok(!TRANSITIONS.active.includes("pending"));
  assert.equal(transitionLabel("closed", "suspended"), "Restore");
  assert.equal(transitionLabel("pending", "active"), "Approve");
});

test("subscription state mirrors the database rules", () => {
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  assert.equal(accessState(null, null, null), "none");
  assert.equal(accessState("trial", "active", day(5)), "trial");
  assert.equal(accessState("trial", "active", day(-1)), "expired");
  assert.equal(accessState("standard", "active", day(10)), "active");
  assert.equal(accessState("standard", "active", day(-3)), "grace");
  assert.equal(accessState("standard", "active", day(-30)), "past_due");
  assert.equal(accessState("standard", "cancelled", day(30)), "cancelled");
});
