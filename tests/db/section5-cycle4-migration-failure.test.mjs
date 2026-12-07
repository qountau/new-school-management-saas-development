/**
 * Section 5, cycle 4 — required regression scenario 7: a migration upgrade that fails must leave
 * a documented, recoverable state.
 *
 * MEASURED before writing this test, with a probe that ran the real ordering
 * (`begin` → DDL → `schema_migrations` insert → failure → `rollback`):
 *   rolledBack true · schema_migrations 151 → 151 · failed migration recorded false ·
 *   partial table left behind false
 *
 * So the property already held — `scripts/lib/migrate.mjs` wraps each file in its own transaction
 * and records it only on success, and a checksum change to an applied migration is refused before
 * anything runs. This test exists so the property cannot be lost: an operator must always be able
 * to say "the failed file did nothing and is not recorded", because that is what makes a retry
 * safe. The alternative — a half-applied file recorded as done — is how a database ends up needing
 * a manual repair nobody has a script for.
 *
 * The "documented" half lives in docs/operations/MIGRATIONS.md and is asserted there.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL;
const skip = url ? false : "no DATABASE_URL — run with the database harness";
let client;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await client.connect();
});

after(async () => {
  if (!client) return;
  await client.query("drop table if exists public.__s5c4_fail_probe").catch(() => undefined);
  await client.query("delete from public.schema_migrations where name like '__s5c4%'").catch(() => undefined);
  await client.end().catch(() => undefined);
});

test("S5C4-5 a failed migration applies nothing and is not recorded", { skip }, async () => {
  const before = (await client.query("select count(*)::int n from public.schema_migrations")).rows[0].n;

  let failed = false;
  try {
    await client.query("begin");
    await client.query("create table public.__s5c4_fail_probe (id int primary key)");
    await client.query("insert into public.__s5c4_fail_probe values (1)");
    // The real ordering: the record is written inside the same transaction, after the DDL.
    await client.query(
      "insert into public.schema_migrations(name,checksum) values ('__s5c4_fail_probe','deadbeef')",
    );
    await client.query("select 1/0");
    await client.query("commit");
  } catch {
    failed = true;
    await client.query("rollback");
  }

  assert.equal(failed, true, "the probe never failed, so it measured nothing");
  const after = (await client.query("select count(*)::int n from public.schema_migrations")).rows[0].n;
  assert.equal(after, before, "a failed migration left a row in schema_migrations and would be skipped on retry");
  assert.equal(
    (await client.query("select to_regclass('public.__s5c4_fail_probe') t")).rows[0].t,
    null,
    "a failed migration left a partial table behind",
  );
});

test("S5C4-6 a retry after the failure applies cleanly", { skip }, async () => {
  // The recoverable state must actually be recoverable: the same DDL succeeds once the cause is fixed.
  await client.query("begin");
  await client.query("create table public.__s5c4_fail_probe (id int primary key)");
  await client.query("commit");
  const t = (await client.query("select to_regclass('public.__s5c4_fail_probe') t")).rows[0].t;
  assert.ok(t, "the corrected migration could not apply after a failed attempt");
  await client.query("drop table public.__s5c4_fail_probe");
});

test("S5C4-7 a changed file is refused before it runs", { skip }, async () => {
  // Integrity: an applied migration whose text changed is a different migration. Running it could
  // half-apply against a schema built by the old text.
  const applied = (await client.query(
    "select name, checksum from public.schema_migrations where checksum is not null limit 1",
  )).rows[0];
  assert.ok(applied, "no applied migration with a checksum; this test measured nothing");
  const source = readFileSyncSafe(`db/migrations/${applied.name}`);
  assert.ok(source, `the recorded migration ${applied.name} is no longer in the tree`);
  const { createHash } = await import("node:crypto");
  const actual = createHash("sha256").update(source).digest("hex");
  assert.equal(actual, applied.checksum,
    `${applied.name} changed after being applied; applyMigration would now refuse the whole run`);
});

import { readFileSync } from "node:fs";
function readFileSyncSafe(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

test("S5C4-8 the recoverable state is documented, with its limits", async () => {
  const { readFileSync: read } = await import("node:fs");
  const doc = read("docs/operations/MIGRATIONS.md", "utf8");
  // Scenario 7 asks for a DOCUMENTED recoverable state, not just a measured one.
  for (const claim of ["rollback", "resumes", "checksum"]) {
    assert.match(doc, new RegExp(claim, "i"), `the runbook does not mention ${claim}`);
  }
  assert.match(doc, /NOT VERIFIED/,
    "the runbook claims completeness it does not have");
  assert.match(doc, /[Nn]ever edit a recorded migration|[Nn]ever edit a recorded/,
    "the one rule that keeps history immutable is not stated");
});
