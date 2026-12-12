/**
 * Migration-ledger drift: does the database have every migration this tree ships?
 *
 * WHY THIS EXISTS — finding D-2 (Section 1, R21).
 *
 * `scripts/verify-neon-runtime-acl.mts` asserted `ledgerApplied < 45`, and
 * `tests/db/section1-acceptance.test.mjs` asserted `applied.length >= 45`. With 167 migration files
 * in the tree, both were satisfied by a database that was **53 migrations behind master** — and that
 * database still reported `"status": "verified"` and `"migrationsApplied": 114`. The threshold had
 * been stale for a long time because nothing tied it to the repository.
 *
 * A count is the wrong primitive regardless: a magic number always drifts. This module compares the
 * **names** in `public.schema_migrations` against the file names in `db/migrations`, so the answer is
 * exact — every missing migration is named, not inferred from a total.
 *
 * It is shared by the verifier (which must fail closed when the hosted database is behind) and by a
 * regression test (which must fail when the comparison itself breaks). One implementation, so the
 * two can never disagree.
 */
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
/** Repo root, from `scripts/lib/` — one level up for `scripts/`, one more for the repo. */
export const MIGRATIONS_DIR = join(here, "..", "..", "db", "migrations");

/** Migration file names this tree ships, sorted. The authoritative list. */
export function repositoryMigrations(dir = MIGRATIONS_DIR) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

/**
 * Compares what is applied to what is shipped.
 *
 * `applied` is read from `public.schema_migrations.name`, which stores the full file name (e.g.
 * `20260101000001_platform_foundation.sql`), so the comparison is exact rather than by prefix.
 *
 * Returns `complete: true` only when the sets match. `unexpected` is reported separately because it
 * means something different — the database has a migration this tree does not ship, which is a
 * sign of an unmerged or hand-written change, not of drift.
 */
export function compareLedger(applied, dir = MIGRATIONS_DIR) {
  const expected = repositoryMigrations(dir);
  const appliedSet = new Set(applied);
  const expectedSet = new Set(expected);
  const missing = expected.filter((name) => !appliedSet.has(name));
  const unexpected = [...appliedSet].filter((name) => !expectedSet.has(name)).sort();
  return {
    expected: expected.length,
    applied: appliedSet.size,
    missing,
    unexpected,
    complete: missing.length === 0 && unexpected.length === 0,
  };
}

/**
 * A short, log-safe rendering: counts plus the first few missing names.
 *
 * Migration names are schema metadata, not tenant data, so naming them leaks nothing — and naming
 * them is the whole point, because "applied=114" told nobody which 53 were absent.
 */
export function describeDrift(result, limit = 5) {
  const parts = [`applied=${result.applied}`, `expected=${result.expected}`];
  if (result.missing.length) {
    const shown = result.missing.slice(0, limit).join(",");
    const more = result.missing.length > limit ? `,+${result.missing.length - limit} more` : "";
    parts.push(`missing=${result.missing.length}(${shown}${more})`);
  }
  if (result.unexpected.length) {
    const shown = result.unexpected.slice(0, limit).join(",");
    const more = result.unexpected.length > limit ? `,+${result.unexpected.length - limit} more` : "";
    parts.push(`unexpected=${result.unexpected.length}(${shown}${more})`);
  }
  return parts.join(" ");
}
