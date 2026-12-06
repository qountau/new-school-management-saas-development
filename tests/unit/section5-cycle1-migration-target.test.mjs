/**
 * Section 5, cycle 1 — finding C15-03 (Medium): `npm run migrate` applies DDL to whatever
 * database `DATABASE_URL_UNPOOLED` happens to point at.
 *
 * The rest of the toolchain already answers "which database is this?": `databaseTarget()` derives
 * a non-secret endpoint/port/database fingerprint and `DATABASE_TARGET_FINGERPRINT` is a hard
 * requirement of `npm run verify:neon-runtime`, `npm run auth:preflight` and the health endpoint.
 * The migration runner used none of it. It refused the wrong ROLE (C13 hardening, MIGRATION_DENIED)
 * and demanded the direct/unpooled URL, but it never asked whether the TARGET was the expected
 * one — so a stray `.env`, a preview deployment's environment, or a copy-paste of the Production
 * connection string into a test shell would apply 149 migrations to the wrong database without a
 * single prompt. `npm run ci` documents that it may execute migrations; that is safe ONLY if the
 * target is wrong-database-proof.
 *
 * The fix keeps the default path working (a disposable local database needs no ceremony) and
 * requires an explicit acknowledgement when the target is not the configured expectation:
 *
 *   - DATABASE_TARGET_FINGERPRINT set  → the target must match it, or the run refuses;
 *   - not set                           → the run refuses unless MIGRATION_ALLOW_UNVERIFIED_TARGET=1,
 *     and says which of the two it is doing.
 *
 * No secret is printed in either branch: the fingerprint is a hash of endpoint/port/database and
 * the refusal names only the reason.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const migrate = readFileSync("scripts/migrate.mjs", "utf8");
const lib = readFileSync("scripts/lib/migrate.mjs", "utf8");

test("C15-20 the migration runner identifies its target before applying DDL", () => {
  assert.match(migrate, /databaseTarget|checkDatabaseTargets|DATABASE_TARGET_FINGERPRINT/,
    "the migration runner never checks which database it is pointing at");
});

test("C15-21 a configured fingerprint that does not match refuses the run", () => {
  assert.match(migrate, /DATABASE_TARGET_FINGERPRINT/);
  assert.match(migrate, /process\.exit\(1\)/, "a mismatch must fail the process");
  // The guard must run before migrations are applied, not after.
  const guardAt = migrate.indexOf("MIGRATIONS REFUSED");
  // The INVOCATION, not the import at the top of the file.
  const runAt = migrate.search(/^runLocalMigrations\(/m);
  assert.ok(guardAt > -1 && runAt > -1 && guardAt < runAt,
    "the target check runs after the migrations it is meant to gate");
});

test("C15-22 an unset fingerprint needs an explicit acknowledgement", () => {
  assert.match(migrate, /MIGRATION_ALLOW_UNVERIFIED_TARGET/,
    "an unconfigured target is silently accepted");
});

test("C15-23 a refusal never prints the connection string or a secret", () => {
  // The refusal path must not echo DATABASE_URL_UNPOOLED: its password would land in shell
  // history, CI logs and the error artifact the workflow uploads on failure.
  // Check the whole file, not per line: a multi-line console.error put the interpolation on a
  // line that matched neither `console.error` nor `process.exit` and slipped through.
  assert.ok(!/\$\{\s*url\s*\}/.test(migrate),
    "the runner interpolates the connection string into a message");
  assert.ok(!/\$\{\s*process\.env\.DATABASE_URL/.test(migrate),
    "the runner interpolates a database URL into a message");
});

test("C15-24 the runner still refuses the wrong role and the pooled URL", () => {
  // Regression: the new target guard must not replace the two guards that already existed.
  assert.match(migrate, /DATABASE_URL_UNPOOLED/);
  assert.match(lib, /MIGRATION_DENIED/);
  assert.match(lib, /rolsuper|rolcreaterole/);
});
