/**
 * Section 5, cycle 2 — the two owner-verified operations claims must not rot.
 *
 * Both were verified by a human action rather than by code, which is exactly the kind of claim
 * that silently stops being true: a ruleset can be relaxed, and a runbook can drift back to
 * "NOT VERIFIED" prose that no longer matches what was actually done. This suite pins the parts
 * that are checkable from the repository.
 *
 * It deliberately does NOT re-assert the Neon drill. That happened in a console this test cannot
 * see, and pretending otherwise would be the invented-evidence failure this audit exists to
 * avoid. What it checks is that the record stays honest: the verified parts are marked verified,
 * and the still-unverified parts are still marked unverified rather than quietly absorbed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const runbook = readFileSync("docs/operations/BACKUP-AND-RESTORE.md", "utf8");
const section = readFileSync("docs/audit-loop/SECTION-5-OPERATIONS.md", "utf8");

test("S5C2-1 the restore runbook records the owner drill as verified, with its limits", () => {
  assert.match(runbook, /Status:\s*VERIFIED/,
    "the runbook is still marked unverified after a completed drill");
  assert.match(runbook, /2026-12-07/, "the drill has no date, so it cannot be aged");
  // The mechanism and the objectives are different claims; the drill proved only the first.
  assert.match(runbook, /0 rows returned/, "the drill's observed result is not recorded");
  for (const stillOpen of [/retention window/i, /RTO/, /RPO/]) {
    assert.match(runbook, stillOpen, `the runbook stopped saying ${stillOpen} is unresolved`);
  }
  assert.ok(
    /NOT VERIFIED/.test(runbook),
    "the runbook claims full verification; the drill did not establish the retention window, " +
      "restore duration, RTO/RPO, encryption or R2 durability",
  );
});

test("S5C2-2 the runbook still refuses the two dangerous underspecifications", () => {
  // A restore that overwrites Production, or one that ignores the migration ledger, are the two
  // mistakes this document exists to prevent. Rewriting it must not lose them.
  assert.match(runbook, /Never restore over the live database|Never restore a database without deciding/i);
  assert.match(runbook, /schema_migrations/);
  assert.match(runbook, /DATABASE_TARGET_FINGERPRINT/);
});

test("S5C2-3 branch protection is recorded as enforced, with the review gap named", () => {
  assert.match(section, /Pull request required before merge[\s\S]{0,80}\*\*yes\*\*/,
    "the ruleset is not recorded as enforcing pull requests");
  assert.match(section, /Non-fast-forward[\s\S]{0,80}\*\*blocked\*\*/);
  // The honest bit: CI is load-bearing but four-eyes review is not.
  assert.match(section, /required_approving_review_count|Required approving review/i);
  assert.match(section, /NOT ENFORCED/i,
    "the record must say that independent review is not enforced rather than implying it is");
});

test("S5C2-4 the required checks the ruleset names actually exist as CI jobs", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  // If a job is renamed, the required status check silently stops matching and the merge gate
  // goes permissive. These are the names the ruleset requires.
  for (const name of [
    "Required checks",
    "Quality",
    "Database and identity",
    "Security and repository policy",
    "Production build",
    "Production browser acceptance",
  ]) {
    assert.ok(ci.includes(`name: ${name}`),
      `the ruleset requires "${name}" but no CI job publishes that name`);
  }
});
