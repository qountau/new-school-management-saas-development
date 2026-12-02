import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
before(() => c.connect());
after(() => c.end());

test("every migrated Better Auth identity retains its business UUID", async () => {
  const { rows: [r] } = await c.query(`select count(*)::int as mapped,
      count(*) filter(where u.id is null)::int as missing
    from better_auth."user" b left join auth.users u on u.id::text=b.id`);
  assert.ok(r.mapped >= 0);
  assert.equal(r.missing, 0);
});

test("credential, session, verification and MFA tables are isolated from application role", async () => {
  await c.query("begin");
  try {
    await c.query("set local role authenticated");
    for (const table of ['"user"', 'session', 'account', 'verification', '"twoFactor"']) {
      await assert.rejects(c.query(`select * from better_auth.${table} limit 1`), /permission denied|row-level security/i);
      await c.query("rollback");
      await c.query("begin");
      await c.query("set local role authenticated");
    }
  } finally { await c.query("rollback"); }
});

test("automated workers resolve to explicit credential-less system actors", async () => {
  const { rows } = await c.query(`select public.platform_settlement_actor()::text settlement,
    public.platform_automation_actor()::text automation`);
  assert.equal(rows[0].settlement, "00000000-0000-4000-8000-000000000101");
  assert.equal(rows[0].automation, "00000000-0000-4000-8000-000000000102");
  const accounts = await c.query(`select count(*)::int n from better_auth.account
    where "userId" in ($1,$2)`, [rows[0].settlement, rows[0].automation]);
  assert.equal(accounts.rows[0].n, 0);
});
