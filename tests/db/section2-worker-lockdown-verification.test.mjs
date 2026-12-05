// S2-039 — the worker lockdown's "final verification" does not verify what the
// lockdown claims to guarantee.
//
// BACKGROUND
// Migration 20261203000045_worker_least_privilege_lockdown.sql re-asserts, on every
// `npm run migrate`, that the three worker roles cannot inherit, cannot log in, and
// carry no elevated attribute. It applies those attributes with a single statement:
//
//   alter role <w> noinherit nologin nosuperuser nocreatedb nocreaterole
//                  noreplication nobypassrls
//
// On a hosted Neon branch the owner hit `insufficient_privilege` here (the branch
// owner lacks CREATEROLE) and changed the migration to swallow the error:
//
//   exception when insufficient_privilege then
//     raise notice '... Skipping, relying on final verification.'
//
// The reasoning is sound ONLY IF the final verification covers every attribute the
// ALTER sets. It does not. The verification block asserts exactly one of the seven:
//
//   select count(*) into v_inherit from pg_roles
//    where rolname in (...) and rolinherit;
//
// So: `rolinherit` is already false on all three roles (measured, and true from the
// moment they were created), which means the existing check can never fire. A role
// that the skipped ALTER would have stripped -- one carrying BYPASSRLS, LOGIN,
// SUPERUSER, CREATEDB, CREATEROLE or REPLICATION -- passes the migration silently.
// BYPASSRLS is the one that matters: it makes every row-level security policy in the
// system inapplicable to that role.
//
// This is not hypothetical for the hosted branch that produced the workaround: there,
// the ALTER is skipped on every run by design, so the branch's worker roles are only
// as tight as they happened to be when created. The verification is the thing that is
// supposed to catch that, and it cannot.
//
// WHAT THIS TEST ASSERTS
// The invariant the migration's own comment relies on: after the lockdown runs, every
// worker role carries NONE of the elevated attributes. It reads the catalogue directly
// so it fails for the real condition rather than for a text match.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const WORKERS = ["maintenance_service", "settlement_service", "sms_service"];

before(async () => {
  await c.connect();
});

after(async () => {
  await c.end();
});

describe("S2-039 the worker lockdown verifies every attribute it sets", () => {
  test("no worker role carries an elevated attribute", async () => {
    const { rows } = await c.query(
      `select rolname, rolinherit, rolcanlogin, rolsuper, rolbypassrls,
              rolcreatedb, rolcreaterole, rolreplication
         from pg_roles
        where rolname = any($1::text[])
        order by rolname`,
      [WORKERS],
    );
    assert.equal(rows.length, WORKERS.length, "all three worker roles must exist");

    const elevated = [];
    for (const r of rows) {
      if (r.rolinherit) elevated.push(`${r.rolname}: INHERIT`);
      if (r.rolcanlogin) elevated.push(`${r.rolname}: LOGIN`);
      if (r.rolsuper) elevated.push(`${r.rolname}: SUPERUSER`);
      if (r.rolbypassrls) elevated.push(`${r.rolname}: BYPASSRLS`);
      if (r.rolcreatedb) elevated.push(`${r.rolname}: CREATEDB`);
      if (r.rolcreaterole) elevated.push(`${r.rolname}: CREATEROLE`);
      if (r.rolreplication) elevated.push(`${r.rolname}: REPLICATION`);
    }
    assert.deepEqual(elevated, [], `worker roles carry elevated attributes: ${elevated.join(", ")}`);
  });

  test("BYPASSRLS specifically is never present on a worker role", async () => {
    // Called out separately because it defeats every RLS policy at once, and because
    // it is the attribute the owner's `insufficient_privilege` workaround can leave
    // behind: the ALTER that would clear it is the statement that gets skipped.
    const { rows } = await c.query(
      "select rolname from pg_roles where rolname = any($1::text[]) and rolbypassrls",
      [WORKERS],
    );
    assert.deepEqual(rows.map((r) => r.rolname), [], "a worker role must never bypass row-level security");
  });

  test("the lockdown chain verifies all seven attributes it sets", async () => {
    // The exception handler in 20261203000045 is only safe if something verifies what
    // the guarded statement does. That file is already applied and must not be edited,
    // so the verification is supplied by 20261203000063 — the check looks at the chain,
    // not at one file, because that is where the guarantee now lives.
    const { readFileSync, readdirSync } = await import("node:fs");
    const files = readdirSync("db/migrations").filter((f) => f.endsWith(".sql")).sort();
    const chain = files
      .filter((f) => f.startsWith("20261203000045") || f.startsWith("20261203000063"))
      .map((f) => readFileSync(`db/migrations/${f}`, "utf8"))
      .join("\n");

    // The verification section of the chain: everything after the primary verification
    // statement in 000045, plus the whole of 000063.
    const tail = chain.slice(chain.lastIndexOf("select count(*) into v_inherit"));
    for (const column of ["rolinherit", "rolcanlogin", "rolsuper", "rolbypassrls",
                          "rolcreatedb", "rolcreaterole", "rolreplication"]) {
      assert.match(
        tail,
        new RegExp(column),
        `the verification chain does not check ${column}, which the skipped ALTER ROLE would have set`,
      );
    }
  });

  test("the database refuses to certify a worker role that bypasses RLS", async () => {
    // Behavioural half: the named check added by 20261203000063 must actually raise.
    // Exercised inside a transaction that is rolled back, so no role is left changed.
    await c.query("begin");
    try {
      await c.query("savepoint armed");
      await c.query("alter role sms_service bypassrls noinherit");
      await assert.rejects(
        c.query("select public.assert_worker_roles_least_privileged()"),
        (e) => {
          assert.equal(e.code, "42501");
          assert.match(e.message, /sms_service: BYPASSRLS/);
          return true;
        },
        "a worker role holding BYPASSRLS must fail the check",
      );
    } finally {
      await c.query("rollback");
    }
    // and the real roles are untouched by that probe
    const { rows } = await c.query(
      "select count(*)::int as n from pg_roles where rolname like '%_service' and rolbypassrls",
    );
    assert.equal(rows[0].n, 0);
  });
});
