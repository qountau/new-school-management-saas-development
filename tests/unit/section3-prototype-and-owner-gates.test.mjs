// Section 3 F2, F3, F4 — the three prototype-lookup and allow-list fixes.
//
// Each case is written so that removing the fix makes it fail, not so that it
// simply describes the new code: the assertions compare the fixed predicate with
// the OLD predicate on the same inputs, and require them to disagree exactly where
// the finding said they would.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { MIGRATION_OWNER_DENIED, migrationOwnerGate } from "../../scripts/lib/migrate.mjs";
import { signIntent, verifyIntent } from "../../src/lib/storage/keys.ts";

// --------------------------------------------------------------------------
// F2 — migration runner owner gate
// --------------------------------------------------------------------------
test("F2: a login without SUPERUSER or CREATEROLE is refused before any DDL", () => {
  const plainOwner = { rolname: "migration_operator", rolsuper: false, rolcreaterole: false };
  const verdict = migrationOwnerGate(plainOwner);
  assert.equal(verdict.ok, false, "the measured failing case must be refused");
  assert.match(verdict.reason, /CREATEROLE|SUPERUSER/);

  // The old rule was `not in [anon, authenticated, better_auth_runtime,
  // maintenance_service, settlement_service]`, which ACCEPTED this login. Prove the
  // two rules disagree on it, so this test dies if the deny-list comes back.
  const oldRuleAccepts = !["anon", "authenticated", "better_auth_runtime", "maintenance_service", "settlement_service"].includes(plainOwner.rolname);
  assert.equal(oldRuleAccepts, true, "sanity: the old rule really did accept a plain owner");
});

test("F2: real schema owners are still allowed", () => {
  assert.equal(migrationOwnerGate({ rolname: "postgres", rolsuper: true, rolcreaterole: true }).ok, true);
  assert.equal(migrationOwnerGate({ rolname: "neon_owner", rolsuper: true, rolcreaterole: false }).ok, true,
    "the managed-Postgres owner is a superuser without CREATEROLE");
});

test("F2: CREATEROLE alone is refused — measured, not assumed", () => {
  // A CREATEROLE-only login passes an attributes-only reading of the requirement and
  // still cannot finish the plan: the worker roles are cluster-wide and owned by
  // another role. Measured on PostgreSQL 16.16: 42501 at file 40/131, with
  // createrole_self_grant both DEFAULT and 'set'.
  const verdict = migrationOwnerGate({ rolname: "s24_mig_owner", rolsuper: false, rolcreaterole: true });
  assert.equal(verdict.ok, false, "CREATEROLE-only must be refused before DDL");
  assert.match(verdict.reason, /CREATEROLE is not enough/);
  assert.match(verdict.reason, /42501|settlement_service/);
});

test("F2: application and worker roles are refused even if they somehow hold CREATEROLE", () => {
  for (const name of MIGRATION_OWNER_DENIED) {
    const verdict = migrationOwnerGate({ rolname: name, rolsuper: true, rolcreaterole: true });
    assert.equal(verdict.ok, false, `${name} must never be a migration owner`);
  }
  assert.ok(MIGRATION_OWNER_DENIED.includes("sms_service"), "the worker set is complete");
});

test("F2: an unresolvable role is refused rather than assumed safe", () => {
  assert.equal(migrationOwnerGate({}).ok, false);
  assert.equal(migrationOwnerGate(null).ok, false);
});

test("F2: the runner checks the gate before the first migration is applied", () => {
  const source = readFileSync("scripts/lib/migrate.mjs", "utf8");
  // The gate must run in the preflight, which happens before the per-file loop.
  const gateAt = source.indexOf("migrationOwnerGate(preflight)");
  const loopAt = source.indexOf("for(const file of files)");
  assert.ok(gateAt > 0, "the gate is called");
  assert.ok(loopAt > gateAt, "the gate must run before the migration loop");
  // The five-name deny-list that caused the finding must be gone.
  assert.doesNotMatch(source, /\["anon","authenticated","better_auth_runtime","maintenance_service","settlement_service"\]\.includes/);
});

// --------------------------------------------------------------------------
// F3 — export kind selector
// --------------------------------------------------------------------------
const EXPORTS = { students: { perm: ["students.view"] }, invoices: { perm: ["finance.view"] } }; // src/dal/reports.ts:35 shape
const oldGuard = (kind) => kind in EXPORTS;
const newGuard = (kind) => Object.hasOwn(EXPORTS, kind);

test("F3: prototype member names no longer pass the export 404 guard", () => {
  for (const kind of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
    assert.equal(oldGuard(kind), true, `sanity: the old guard accepted ${kind}`);
    assert.equal(newGuard(kind), false, `${kind} must be rejected as an unknown export kind`);
  }
});

test("F3: declared export kinds still pass, and nothing else does", () => {
  for (const kind of Object.keys(EXPORTS)) assert.equal(newGuard(kind), true, kind);
  for (const kind of ["", "Students", "students ", "student", "balance"]) assert.equal(newGuard(kind), false, kind);
});

test("F3: the route uses the own-property guard, not the `in` operator", () => {
  const route = readFileSync("src/app/api/export/[kind]/route.ts", "utf8");
  assert.match(route, /Object\.hasOwn\(EXPORTS, kind\)/);
  // Strip comments first: the fix's own explanation quotes the old expression.
  const code = route.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /kind in EXPORTS/);
});

// --------------------------------------------------------------------------
// F4 — student list ordering
// --------------------------------------------------------------------------
const SORTS = {
  name: "lower(s.last_name), lower(s.first_name)",
  admission: "s.admission_number",
  class: "c.level_order nulls last, c.name",
  status: "s.status",
};
const oldOrder = (sort) => `${SORTS[sort ?? "name"] ?? SORTS.name} desc`;
const newOrder = (sort) => `${SORTS[Object.hasOwn(SORTS, sort ?? "") ? sort : "name"]} desc`;

test("F4: a prototype sort key can no longer reach the ORDER BY clause", () => {
  for (const sort of ["toString", "constructor", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
    // The old expression interpolated inherited Function.prototype.toString source.
    assert.match(oldOrder(sort), /function .*\[native code\]/, `sanity: ${sort} used to emit function source`);
    assert.equal(newOrder(sort).includes("function"), false, `${sort} must never reach the SQL`);
    assert.equal(newOrder(sort), `${SORTS.name} desc`, `${sort} must order exactly like the default`);
  }
  // `__proto__` is the one prototype name that is NOT inherited-function shaped: the
  // lookup returns Object.prototype, so the old code emitted "[object Object]" into
  // the ORDER BY (measured: Postgres 42601 syntax error at or near "Object"). It is
  // still a crash, so it is still covered — by a different assertion.
  assert.equal(oldOrder("__proto__"), "[object Object] desc", "sanity: the measured 42601 input");
  assert.equal(newOrder("__proto__"), `${SORTS.name} desc`, "__proto__ must now fall back too");
});

test("F4: every declared sort key still works and an unknown one falls back", () => {
  for (const sort of Object.keys(SORTS)) assert.equal(newOrder(sort), `${SORTS[sort]} desc`);
  for (const sort of ["", "Name", "admission; drop table students", "name'--"]) {
    assert.equal(newOrder(sort), `${SORTS.name} desc`, `"${sort}" must fall back, not be interpolated`);
  }
});

test("F4: the DAL uses an own-property check before interpolating the ordering", () => {
  const dal = readFileSync("src/dal/students.ts", "utf8");
  assert.match(dal, /Object\.hasOwn\(SORTS, f\.sort \?\? ""\)/);
  assert.doesNotMatch(dal, /\$\{SORTS\[f\.sort \?\? "name"\] \?\? SORTS\.name\}/);
});

// --------------------------------------------------------------------------
// Hardening — the upload intent has its own key
// --------------------------------------------------------------------------
test("hardening: the upload intent is signed with UPLOAD_INTENT_SECRET, never the session key", () => {
  const dal = readFileSync("src/dal/files.ts", "utf8");
  const secretFn = dal.slice(dal.indexOf("const secret = () =>"), dal.indexOf("const INTENT_TTL_SECONDS"));
  assert.match(secretFn, /process\.env\.UPLOAD_INTENT_SECRET/);
  assert.doesNotMatch(secretFn, /BETTER_AUTH_SECRET/, "the session-signing key must not sign upload intents");
  assert.doesNotMatch(dal, /process\.env\.BETTER_AUTH_SECRET/, "no fallback to the other boundary's key");
});

test("hardening: an intent signed with one key does not verify under another", () => {
  const intent = {
    key: "uploads/11111111-1111-4111-8111-111111111111/a.pdf", schoolId: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222", studentId: null, docType: "other", name: "a.pdf",
    mime: "application/pdf", size: 10, sha256: "a".repeat(64), exp: Math.floor(Date.now() / 1000) + 600,
  };
  const sessionKey = "s".repeat(40);
  const uploadKey = "u".repeat(40);
  const token = signIntent(intent, uploadKey);
  assert.ok(verifyIntent(token, uploadKey), "the intent verifies under its own key");
  assert.equal(verifyIntent(token, sessionKey), null, "and never under the session key");
});

// --------------------------------------------------------------------------
// Hardening — the R2 checksum probe is a release gate and must stay in the tool
// --------------------------------------------------------------------------
test("hardening: r2:selftest reports a missing R2 checksum as INFO and a wrong one as FAIL", () => {
  const selftest = readFileSync("scripts/r2-selftest.mts", "utf8");
  const presign = readFileSync("src/lib/storage/presign.ts", "utf8");
  // R2 does not return ChecksumSHA256 on HeadObject (owner-measured 2026-12-03), so an
  // absent digest must be INFO — a hard failure there would block a correct release.
  const headBlock = selftest.slice(
    selftest.indexOf("const expected = createHash"), selftest.indexOf("const dl = await presignDownload"),
  );
  assert.match(headBlock, /INFO {2}HEAD returned no x-amz-checksum-sha256/,
    "an absent digest is informational on R2");
  assert.match(headBlock, /checksumSha256 === expected/,
    "but a digest that IS returned must still be compared");
  assert.doesNotMatch(headBlock, /^\s*line\(h\?\.checksumSha256 === expected/m,
    "the comparison must sit in the else branch, not run when the digest is absent");
  // The binding that actually protects a document must be asserted by the probe.
  assert.match(selftest, /upload whose bytes differ from the approved SHA-256 is refused/);
  // and it must ride on the signed PUT, not only on a read-back.
  assert.match(presign, /ChecksumSHA256: b64/);
  assert.match(presign, /ChecksumMode:\s*ChecksumMode\.ENABLED/);
});
