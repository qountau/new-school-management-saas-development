import "dotenv/config";
import { databaseTarget } from "../src/lib/database-target.ts";
import { runLocalMigrations } from "./lib/migrate.mjs";

// Migrations require Neon's direct connection. Never run DDL through the
// transaction pooler used by serverless runtime requests.
const url = process.env.DATABASE_URL_UNPOOLED;
if (!url) {
  console.error("DATABASE_URL_UNPOOLED is required for migrations");
  process.exit(1);
}

/**
 * Finding C15-03: applying 149 migrations is the single most destructive routine action in this
 * repository, and until now the runner only checked the ROLE, never the TARGET. The rest of the
 * toolchain already can answer "which database is this?" — `databaseTarget()` hashes
 * endpoint/port/database into a non-secret fingerprint, and DATABASE_TARGET_FINGERPRINT gates
 * `verify:neon-runtime`, `auth:preflight` and `/api/health`.
 *
 * A disposable local database must stay frictionless (`npm run ci` runs migrations), so the
 * default is not "refuse everything". The rule is:
 *
 *   fingerprint configured → it must match, exactly as the preflights require;
 *   fingerprint absent     → the operator must acknowledge that the target is unverified.
 *
 * Neither branch prints the connection string or its password: a refusal ends up in CI logs and
 * in the failure artifact the workflow uploads.
 */
const expected = process.env.DATABASE_TARGET_FINGERPRINT?.trim();
let fingerprint;
try {
  fingerprint = databaseTarget(url).fingerprint;
} catch {
  console.error("MIGRATIONS REFUSED: DATABASE_URL_UNPOOLED is not a usable postgres target");
  process.exit(1);
}

if (expected) {
  if (!/^[a-f0-9]{64}$/.test(expected) || expected !== fingerprint) {
    console.error(
      "MIGRATIONS REFUSED: the database at DATABASE_URL_UNPOOLED does not match " +
        "DATABASE_TARGET_FINGERPRINT. Nothing was applied.",
    );
    process.exit(1);
  }
} else if (process.env.MIGRATION_ALLOW_UNVERIFIED_TARGET !== "1") {
  console.error(
    "MIGRATIONS REFUSED: DATABASE_TARGET_FINGERPRINT is not set, so this run cannot prove " +
      "which database it would change. Set it (npm run auth:target-fingerprint) or set " +
      "MIGRATION_ALLOW_UNVERIFIED_TARGET=1 for a disposable local database. Nothing was applied.",
  );
  process.exit(1);
}

runLocalMigrations(url)
  .then((n) => console.log(`done: ${n} migration(s) applied`))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
