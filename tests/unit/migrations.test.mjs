import assert from "node:assert/strict";
import { test } from "node:test";
import { validateMigrationFiles } from "../../scripts/lib/migrate.mjs";

test("migration versions are unique and names deterministic", () => {
  assert.deepEqual(
    validateMigrationFiles(["20260101000001_first.sql", "20260101000002_second.sql"]),
    ["20260101000001_first.sql", "20260101000002_second.sql"],
  );
  assert.throws(
    () => validateMigrationFiles(["20260101000001_first.sql", "20260101000001_other.sql"]),
    /Duplicate migration version 20260101000001/,
  );
  assert.throws(() => validateMigrationFiles(["bad-name.sql"]), /Invalid migration file name/);
});
