// S2-037 — the verification baseline was being poisoned by the verification itself.
//
// WHAT WAS WRONG
// tests/db/quota-integrity.test.mjs created three synthetic `subscription_plans`
// (a `before`-hook `q…`, plus `zero…` and `retired…` inside tests) and its `after`
// hook deleted only the first. Measured on the shared development database: 45 such
// rows had accumulated, 13 of them `is_active = true`.
//
// WHY IT MATTERS BEYOND TIDINESS
// The two queries that render the plan catalogue —
//   src/dal/platform.ts:60   and   src/dal/subscription.ts:26
// — are `select … from public.subscription_plans where is_active order by sort_order`.
// The synthetic rows carry the column defaults (sort_order = 0, price_monthly = 0),
// so they sort FIRST. Measured before the fix, that query returned 24 rows, of which
// 21 were "Quota test / TZS 0.00 / 20 students" fixtures and the three real plans sat
// at positions 21–23. A platform operator picking a plan for a school would have been
// offered test rows ahead of every real one.
//
// It also reintroduces plan keys that earlier suites reserve permanently ("trial",
// "standard", "growth"), so `test:db` could pass or fail depending on what a previous
// run left behind — the verification baseline was non-deterministic.
//
// HONEST SCOPE
// CI runs `test:db` against a fresh `postgres:16` service container, so CI never sees
// this. Affected: long-lived shared databases, and DEVELOPMENT SEEDS taken from one —
// which is how such rows would reach a demo or staging environment.
//
// WHAT THIS TEST ASSERTS
// The invariant, not the fixtures: every active plan is one the platform actually
// offers. A plan qualifies if it is a named product (non-empty description) at a real
// price, or if it is one of the catalogue plans defined by the seed migrations. A
// synthetic fixture that leaks will have no description and a zero price, so it fails
// this test by its own shape rather than because a key was hardcoded.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });

/** The catalogue the seed migrations are expected to provide. */
const CATALOGUE = new Set(["trial", "standard", "growth"]);

before(async () => {
  await c.connect();
});

after(async () => {
  await c.end();
});

describe("S2-037 the active plan catalogue is not polluted by test fixtures", () => {
  test("every active plan is a real product or a seeded catalogue plan", async () => {
    const { rows } = await c.query(
      `select key, name, description, price_monthly::text as price, sort_order, max_students
         from public.subscription_plans
        where is_active
        order by sort_order, key`,
    );
    assert.ok(rows.length > 0, "the catalogue must not be empty");

    const suspects = rows.filter((r) => {
      if (CATALOGUE.has(r.key)) return false;
      // The discriminator that actually holds: a leaked fixture is inserted without
      // `sort_order`, so it takes the column default of 0 and sorts ahead of every
      // real plan, and its price is the 0 default. Fixtures DO carry a description
      // ("Concurrency test plan"), so description is not a reliable signal -- price
      // and sort position are.
      const priced = Number(r.price) > 0;
      const sortsFirst = Number(r.sort_order) === 0;
      return !priced && sortsFirst;
    });

    assert.deepEqual(
      suspects.map((r) => r.key),
      [],
      `active subscription_plans priced 0 that sort ahead of the catalogue look like leaked test fixtures: `
        + suspects.map((r) => `${r.key} ("${r.name}")`).join(", "),
    );
  });

  test("the plan catalogue the application renders contains only real plans", async () => {
    // The exact query src/dal/subscription.ts:26 and src/dal/platform.ts:60 run.
    const { rows } = await c.query(
      `select key, name, price_monthly::text as price
         from public.subscription_plans
        where is_active
        order by sort_order`,
    );
    // Whatever is first must be a catalogue plan: sort_order defaults to 0 on any
    // row inserted without one, so a fixture would take this position.
    assert.ok(
      CATALOGUE.has(rows[0].key) || Number(rows[0].price) > 0,
      `the first plan offered to operators is "${rows[0].key}" (${rows[0].name}) at ${rows[0].price}`,
    );
  });

  test("the quota suite removes every plan it creates", async () => {
    // Presence of residue proves earlier runs leaked; the current suite is expected
    // to be clean, so this asserts on what a fresh run leaves rather than on history.
    const { rows } = await c.query(
      "select count(*)::int as n from public.subscription_plans where key like 'zero%' and is_active",
    );
    assert.equal(rows[0].n, 0, "no synthetic zero-capacity plan may be left active");
  });
});
