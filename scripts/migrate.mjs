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
/**
 * S5-C1-03: the acknowledgement alone was not enough.
 *
 * MEASURED: with DATABASE_URL_UNPOOLED pointing at
 * `ep-prod-abc123.us-east-2.aws.neon.tech` and no fingerprint, setting the ordinary boolean
 * MIGRATION_ALLOW_UNVERIFIED_TARGET=1 let the run proceed to "Connection terminated unexpectedly"
 * -- i.e. it was talking to the production host. That flag lives in this repository's own gate
 * environment and in CI config, which is exactly the place a stale `=1` survives; a `.env.local`
 * exported into the shell is how the production URL arrives in the same process. Requiring a
 * fingerprint is the strong control, but the escape hatch has to be narrow too: it now only
 * applies to a target that is provably local.
 */
const localHost = (hostname) => {
  const h = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "postgres" || h.endsWith(".local")) return true;
  if (h === "::1" || h.startsWith("127.")) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h)) return true;
  const m = /^172\.(\d{1,3})\./.exec(h);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
};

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
} else if (!localHost(new URL(url).hostname)) {
  // The acknowledgement covers a disposable LOCAL database only. A remote target needs a
  // fingerprint, full stop: that is the difference between "I know this is scratch" and
  // "I hope this is scratch". The host is never printed -- the target family is enough.
  console.error(
    "MIGRATIONS REFUSED: MIGRATION_ALLOW_UNVERIFIED_TARGET only applies to a local database, " +
      "and this target is not local. Set DATABASE_TARGET_FINGERPRINT to prove which database " +
      "this is. Nothing was applied.",
  );
  process.exit(1);
}

runLocalMigrations(url)
  .then((n) => console.log(`done: ${n} migration(s) applied`))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
