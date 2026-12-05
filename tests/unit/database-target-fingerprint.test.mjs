// The Neon evidence row cannot close without a DATABASE_TARGET_FINGERPRINT, and the value
// must be produced by the SAME derivation the verifier compares against. If the helper and
// the verifier ever disagree, an operator gets `target_expected_mismatch` and reasonably
// concludes the database is misconfigured — when in fact the tooling drifted. That failure
// mode costs a round trip against a hosted branch and undermines trust in the evidence.
//
// So: pin the helper to the real implementation, and pin the properties that make the
// fingerprint meaningful (pooled and direct hostnames of one branch must agree).
import assert from "node:assert/strict";
import { test } from "node:test";
import { databaseTarget, checkDatabaseTargets } from "../../src/lib/database-target.ts";

test("the fingerprint helper agrees with the verifier's derivation", () => {
  const url = "postgresql://app_runtime:pw@ep-cool-branch-12345-pooler.eu-central-1.aws.neon.tech/neondb";
  // scripts/print-db-fingerprint.mts prints exactly databaseTarget(url).fingerprint.
  const fingerprint = databaseTarget(url).fingerprint;
  assert.match(fingerprint, /^[a-f0-9]{64}$/, "a 64-char hex digest");

  // checkDatabaseTargets is what verify-neon-runtime-acl.mts calls; a fingerprint we emit
  // must satisfy it as 'verified', not 'expected_mismatch'.
  const check = checkDatabaseTargets(url, url, fingerprint);
  assert.equal(check.ok, true);
  assert.equal(check.code, "verified");
});

test("pooled and direct hostnames of one branch fingerprint identically", () => {
  const pooled = "postgresql://a:p@ep-cool-branch-12345-pooler.eu-central-1.aws.neon.tech/neondb";
  const direct = "postgresql://a:p@ep-cool-branch-12345.eu-central-1.aws.neon.tech/neondb";
  assert.equal(databaseTarget(pooled).fingerprint, databaseTarget(direct).fingerprint,
    "-pooler is normalised away, so either connection string may be used as input");
});

test("a different branch or database produces a different fingerprint", () => {
  const base = "postgresql://a:p@ep-cool-branch-12345.eu-central-1.aws.neon.tech/neondb";
  const otherBranch = "postgresql://a:p@ep-other-branch-99999.eu-central-1.aws.neon.tech/neondb";
  const otherDb = "postgresql://a:p@ep-cool-branch-12345.eu-central-1.aws.neon.tech/otherdb";
  const f = databaseTarget(base).fingerprint;
  assert.notEqual(databaseTarget(otherBranch).fingerprint, f);
  assert.notEqual(databaseTarget(otherDb).fingerprint, f);
});

test("the fingerprint contains no secret material", () => {
  const url = "postgresql://app_runtime:sup3r-s3cret-pw@ep-cool-branch-12345-pooler.eu-central-1.aws.neon.tech/neondb";
  const f = databaseTarget(url).fingerprint;
  assert.ok(!f.includes("sup3r"), "no password fragment");
  assert.ok(!f.includes("app_runtime"), "no username");
  assert.ok(!f.includes("neon"), "no hostname fragment");
});

test("an invalid target is rejected rather than silently hashed", () => {
  assert.throws(() => databaseTarget("not-a-url"));
  const check = checkDatabaseTargets("not-a-url", "not-a-url", "a".repeat(64));
  assert.equal(check.ok, false);
  assert.equal(check.code, "invalid_configuration");
});
