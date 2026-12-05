/**
 * Print the non-secret target fingerprint for a connection string, using the exact
 * same derivation as src/lib/database-target.ts (endpoint + port + database, sha256).
 *
 * Why: DATABASE_TARGET_FINGERPRINT is a hard requirement of `npm run verify:neon-runtime`,
 * and the 64-hex value must be produced by the same code the verifier compares against.
 * Asking an operator to hand-roll a hash invites a mismatch that looks like a failed
 * security check when it is only a typo.
 *
 * The pooled and direct hostnames for one Neon branch normalise to the SAME fingerprint,
 * because `-pooler` is stripped. The output contains no secret: it is a one-way digest of
 * the host, port and database name.
 *
 *   npx tsx scripts/print-db-fingerprint.mts '<connection-string>'
 */
import { databaseTarget } from "../src/lib/database-target.ts";
const url = (process.argv[2] ?? process.env.DATABASE_URL_UNPOOLED ?? "").trim();
if (!url) {
  console.error("usage: npx tsx scripts/print-db-fingerprint.mts '<connection-string>'");
  process.exit(1);
}
try {
  console.log(databaseTarget(url).fingerprint);
} catch {
  console.error("invalid database target: expected a postgres:// connection string with a database name");
  process.exit(1);
}
