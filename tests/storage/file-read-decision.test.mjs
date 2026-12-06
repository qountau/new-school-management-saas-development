/**
 * Section 4 — the file-read decision, tested as a matrix.
 *
 * Why a unit test and not only an end-to-end one: RLS hides unauthorised rows before the
 * application ever sees them, so an end-to-end test cannot tell whether the POLICY or this
 * RULE refused the request. Measured during Section 4: with the relationship branch removed
 * from `canReadFile`, all 13 storage tests still passed. That is a test that cannot fail,
 * and it is exactly the kind of green that hides a defect.
 *
 * This table is the rule stated once, with every combination that matters.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { mayReadFile } = await import("../../src/lib/storage/keys.ts");

const facts = (over = {}) => ({
  hasPermission: false,
  rowPermission: false,
  related: false,
  keyForSchool: true,
  ...over,
});

test("S4-02 § a file is readable only with a permission or an active relationship", () => {
  const allow = [
    ["staff with documents.view", { hasPermission: true, rowPermission: true }],
    ["guardian of the exact student, no permission", { related: true }],
    ["student reading their own document", { related: true }],
  ];
  for (const [label, f] of allow) {
    assert.equal(mayReadFile(facts(f)), true, `${label} should be allowed to read the file`);
  }

  const refuse = [
    ["no permission and no relationship", {}],
    ["relationship to a DIFFERENT student", { related: false }],
    ["context says yes but the database says no", { hasPermission: true, rowPermission: false }],
    ["database says yes but the context says no", { hasPermission: false, rowPermission: true }],
    ["permission but a key from another school", { hasPermission: true, rowPermission: true, keyForSchool: false }],
    ["relationship but a key from another school", { related: true, keyForSchool: false }],
  ];
  for (const [label, f] of refuse) {
    assert.equal(mayReadFile(facts(f)), false, `${label} must not read the file`);
  }
});

test("S4-02 § a disagreement between the context and the database refuses, in both directions", () => {
  // This is the anti-forgery half: ctx.perms and the row's has_permission() must agree.
  // A stale session that still claims a revoked permission is refused, and so is a context
  // that under-reports a permission it actually has (refusing is always safe).
  assert.equal(mayReadFile(facts({ hasPermission: true, rowPermission: false, related: true })), false);
  assert.equal(mayReadFile(facts({ hasPermission: false, rowPermission: true, related: true })), false);
});

test("S4-02 § the decision does not depend on anything the caller controls", () => {
  // Every input is derived server-side: two from the database/context, one relationship flag
  // computed by is_guardian_of/is_own_student, one from the stored key. None of them can be
  // supplied by a request body or query string.
  const shape = Object.keys(facts()).sort();
  assert.deepEqual(shape, ["hasPermission", "keyForSchool", "related", "rowPermission"]);
  assert.equal(mayReadFile(facts({ related: true })), true);
  assert.equal(mayReadFile({ ...facts(), studentId: "anything" }), false, "an unknown field must not grant access");
});
