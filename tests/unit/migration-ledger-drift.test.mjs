/**
 * Section 1, R21 — findings D-1 and D-2.
 *
 * D-2 is the finding that mattered: `verify:neon-runtime` accepted `ledgerApplied < 45` and
 * `section1-acceptance` accepted `applied.length >= 45`, against 167 migration files. A database
 * **53 migrations behind master** therefore reported `"status": "verified"` and
 * `"migrationsApplied": 114`. Nothing anywhere compared the applied ledger to the repository.
 *
 * These tests fail if that comparison is ever loosened again, if a migration is missing from the
 * repository directory, or if the comparison silently treats "extra migrations" as success.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { compareLedger, repositoryMigrations, MIGRATIONS_DIR } from "../../scripts/lib/migration-ledger.mjs";

describe("D-2 the ledger is compared to the repository by NAME, not by count", () => {
  const shipped = repositoryMigrations();

  it("reads the real migration directory and finds a substantial chain", () => {
    assert.ok(shipped.length > 100, `expected the full chain, saw ${shipped.length}`);
    for (const name of shipped) assert.match(name, /^\d{14}_[a-z0-9_]+\.sql$/, `unexpected migration name ${name}`);
    assert.equal(new Set(shipped).size, shipped.length, "duplicate migration numbers would break ordering");
  });

  it("reports COMPLETE only when every shipped migration is applied", () => {
    const result = compareLedger(shipped);
    assert.equal(result.complete, true);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.unexpected, []);
    assert.equal(result.expected, shipped.length);
  });

  it("names every migration the database is missing — the 53-away case", () => {
    // Exactly the shape reported on the Neon audit branch: everything up to a cutoff, nothing after.
    const cutoff = "20261203000070_payment_allocation_cap_not_public.sql";
    const stale = shipped.filter((name) => name <= cutoff);
    const result = compareLedger(stale);

    assert.equal(result.complete, false, "a database behind master must never be called complete");
    assert.equal(result.applied, stale.length);
    assert.ok(result.missing.length > 0, "the missing migrations must be named, not inferred from a total");
    assert.ok(result.missing.every((name) => name > cutoff), "the missing ones are exactly the ones after the cutoff");
    assert.equal(result.missing.length + result.applied, shipped.length);
  });

  it("would have caught the 114-of-167 database that the old threshold passed", () => {
    // The old assertion was `>= 45`. 114 satisfied it. The name comparison does not.
    const first114 = shipped.slice(0, 114);
    const result = compareLedger(first114);
    assert.ok(first114.length >= 45, "the old threshold was satisfied at this point — that is the bug");
    assert.equal(result.complete, false, "but the correct check fails, which is the fix");
    assert.equal(result.missing.length, shipped.length - 114);
  });

  it("rejects an EMPTY ledger instead of treating it as nothing to do", () => {
    const result = compareLedger([]);
    assert.equal(result.complete, false);
    assert.equal(result.missing.length, shipped.length);
    assert.equal(result.applied, 0);
  });

  it("reports an UNEXPECTED migration separately from a missing one", () => {
    // A row in the ledger that this tree does not ship is an unmerged or hand-written change.
    // Folding it into a total would hide it, so it is a distinct answer.
    const result = compareLedger([...shipped, "20990101000001_from_the_future.sql"]);
    assert.equal(result.complete, false);
    assert.deepEqual(result.unexpected, ["20990101000001_from_the_future.sql"]);
    assert.deepEqual(result.missing, []);
  });

  it("is not fooled by a count that merely matches", () => {
    // 167 names, one wrong: the old count-based check would pass, the name check must not.
    const impostor = shipped.map((name, i) => (i === 0 ? "20250101000001_not_a_real_migration.sql" : name));
    assert.equal(impostor.length, shipped.length, "same count, by construction");
    const result = compareLedger(impostor);
    assert.equal(result.complete, false);
    assert.deepEqual(result.missing, [shipped[0]]);
    assert.deepEqual(result.unexpected, ["20250101000001_not_a_real_migration.sql"]);
  });
});

describe("D-2 the shipped list is read from db/migrations, not hard-coded", () => {
  it("MIGRATIONS_DIR points at the repository's migration directory", () => {
    assert.ok(MIGRATIONS_DIR.endsWith("db/migrations"), MIGRATIONS_DIR);
    const onDisk = readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith(".sql")).length;
    assert.equal(repositoryMigrations().length, onDisk);
  });

  it("no stale magic threshold survives in the verifier or the acceptance test", async () => {
    const { readFile } = await import("node:fs/promises");
    const verifier = await readFile(new URL("../../scripts/verify-neon-runtime-acl.mts", import.meta.url), "utf8");
    const acceptance = await readFile(new URL("../../tests/db/section1-acceptance.test.mjs", import.meta.url), "utf8");

    // `ledgerApplied < 45` and `applied.length >= 45` are the exact assertions that allowed 53
    // missing migrations to pass. If either returns, this test fails.
    // Strip comments first: a comment that QUOTES the old threshold is documentation, not a
    // regression. Only executable text counts.
    const code = (text) => text.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    assert.ok(!/ledgerApplied\s*<\s*\d+/.test(code(verifier)), "the verifier must compare names, not a magic count");
    assert.ok(!/applied\.length\s*>=\s*\d+/.test(code(acceptance)), "the acceptance test must compare names, not a magic count");
    assert.match(verifier, /compareLedger/, "the verifier must use the shared comparison");
    assert.match(acceptance, /compareLedger/, "the acceptance test must use the shared comparison");
  });

  it("the verifier probes the ledger as the APP ROLE, not only as the login (D-1)", async () => {
    const { readFile } = await import("node:fs/promises");
    const verifier = await readFile(new URL("../../scripts/verify-neon-runtime-acl.mts", import.meta.url), "utf8");

    // The application reads the ledger after `set local role authenticated`. A probe that only runs
    // as the NOINHERIT login cannot see an exposure on `authenticated` — that was D-1.
    assert.match(verifier, /set local role authenticated/, "the ledger probe must switch to the app role");
    assert.match(verifier, /probeLedger\("app_role_authenticated"/, "and probe it under that identity");
    assert.ok(
      !/fail\("migration_ledger_readable_by_runtime_login"[\s\S]{0,200}?ledgerApplied\s*</.test(verifier),
      "the runtime-login probe alone is the D-1 defect",
    );
  });
});
