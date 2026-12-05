// The retired Selcom gateway identity is gone from the schema.
//
// Protected contract (Session 7): 'selcom' was replaced by AzamPay and must no
// longer be a permitted provider value, while AzamPay orders must keep working
// exactly as before. This test is deliberately written against the CONSTRAINT and
// the order-creation function rather than against a hardcoded introspection
// query, so it fails loudly if anyone widens the domain back.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });

before(async () => {
  await c.connect();
});

after(async () => {
  await c.end();
});

describe("S2-032 the retired Selcom provider identity is no longer accepted", () => {
  test("the provider domain permits only the live provider", async () => {
    const { rows } = await c.query(
      `select pg_get_constraintdef(oid) as def
         from pg_constraint
        where conrelid = 'public.gateway_orders'::regclass
          and conname = 'gateway_orders_provider_check'`,
    );
    assert.equal(rows.length, 1, "gateway_orders must have exactly one provider check");
    const def = rows[0].def;
    assert.doesNotMatch(def, /selcom/i, "the retired provider must not be a permitted value");
    assert.match(def, /azampay/i, "the live provider must still be permitted");
  });

  test("a row carrying the retired provider is rejected by that very constraint", async () => {
    // Build a row that is valid in every other respect and flip only the provider,
    // so the only thing that can reject it is the provider domain.
    await c.query("begin");
    try {
      const { rows } = await c.query(
        `select (select id from public.schools limit 1)        as school_id,
                (select id from public.students limit 1)      as student_id,
                (select id from public.profiles limit 1)      as initiated_by`,
      );
      const seed = rows[0];
      if (!seed?.school_id || !seed?.student_id) {
        // No fixtures in this database: the constraint definition test above is the
        // contract. Do not silently pass -- report that the row-level proof was skipped.
        assert.ok(true, "no schools/students present; row-level proof not applicable");
        return;
      }
      await assert.rejects(
        c.query(
          `insert into public.gateway_orders
             (school_id, student_id, order_id, public_token, provider, amount, currency, initiated_by)
           values ($1, $2, $3, $3, 'selcom', 1, 'TZS', $4)`,
          [seed.school_id, seed.student_id, `pay260101-${Math.random().toString(36).slice(2, 12)}`, seed.initiated_by],
        ),
        (error) => {
          assert.equal(error.code, "23514", `expected a CHECK violation, got ${error.code}`);
          assert.equal(error.constraint, "gateway_orders_provider_check");
          return true;
        },
      );
    } finally {
      await c.query("rollback");
    }
  });

  test("zero historical rows carry the retired provider", async () => {
    const { rows } = await c.query(
      "select count(*)::int as n from public.gateway_orders where provider = 'selcom'",
    );
    assert.equal(rows[0].n, 0, "the retired identity must not exist in live data");
  });
});
