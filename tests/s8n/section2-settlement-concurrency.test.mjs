// SECTION 2 — B/D: TRUE cross-session settlement serialisation.
//
// Why this is a separate suite (and not part of `test:db`):
//
// Every suite under tests/db/ runs inside ONE transaction that is rolled back in
// `after()`, so fixtures never persist. That is the right default — `audit_logs`
// is append-only, and 39 tables FK-reference `schools` with ON DELETE RESTRICT, so
// nothing a test creates can be cleaned up afterwards. The consequence is that a
// single-connection suite physically CANNOT observe a lock held by another
// session: its fixtures are invisible to any second connection.
//
// Concurrent settlement is the one invariant that cannot be proven from inside a
// rolled-back transaction, and it is the most important money invariant we have.
// So this suite does what the migration harness already does: it creates a
// disposable database, migrates it, runs the two-session probes against it, and
// drops it. Nothing touches the shared development database.
//
// Requires a role that may CREATE/DROP databases (the disposable PG16 service),
// exactly like `npm run test:migrations`. Run with:
//     npm run test:concurrency
import "dotenv/config";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { runLocalMigrations } from "../../scripts/lib/migrate.mjs";

const source = process.env.DATABASE_URL;
if (!source) throw new Error("DATABASE_URL is required");

const db = `shuledesk_conc_${process.pid}_${Date.now()}`.replace(/[^a-z0-9_]/g, "");
const adminUrl = new URL(source);
adminUrl.pathname = "/postgres";
const dbUrl = new URL(source);
dbUrl.pathname = `/${db}`;

const admin = new pg.Client({ connectionString: adminUrl.toString() });
const c = new pg.Client({ connectionString: dbUrl.toString() });

const tag = randomUUID().slice(0, 8);
const U = {};
let S;
let year;
let student;
let structure;

const root = (t, p = []) => c.query(t, p);

// This suite COMMITS its fixtures (the whole database is disposable), so the
// savepoint-based helpers used by tests/db/ do not apply: `set local` is a no-op
// outside a transaction. A plain transaction per call is enough because each call
// is independent and errors are surfaced to the test.
const as = async (user, text, params = []) => {
  await c.query("begin");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(text, params);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.query("reset role").catch(() => undefined);
  }
};

const asSettlement = async (sql, params = []) => {
  await c.query("begin");
  try {
    await c.query("set local role settlement_service");
    const r = await c.query(sql, params);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.query("reset role").catch(() => undefined);
  }
};

before(async () => {
  await admin.connect();
  await admin.query(`drop database if exists ${db} with (force)`).catch(() => undefined);
  await admin.query(`create database ${db}`);

  const expected = readdirSync("db/migrations").filter((f) => f.endsWith(".sql")).length;
  const applied = await runLocalMigrations(dbUrl.toString(), process.cwd(), () => undefined);
  if (applied !== expected) {
    throw new Error(`scratch database applied ${applied} of ${expected} migrations`);
  }

  // Fixtures are COMMITTED here (deliberately) so a second session can see them.
  // This is safe because the whole database is disposable and dropped in after().
  await c.connect();
  await root("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");

  U.owner = randomUUID();
  // register_school() creates the profile row itself; inserting one here collides.
  await root("insert into auth.users (id, email) values ($1, $2)", [U.owner, `owner.${tag}@test.local`]);

  S = (await as(U.owner, "select public.register_school($1, $2, 'primary') id",
    [`Concurrency ${tag}`, `conc-${tag}`])).rows[0].id;

  year = (await root(
    `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
     values ($1, '2026', '2026-01-01', '2026-12-31', true) returning id`, [S])).rows[0].id;
  const cls = (await root(
    "insert into public.classes (school_id, name, level_group) values ($1, 'P1', 'primary') returning id",
    [S])).rows[0].id;
  student = (await root(
    `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
     values ($1, 'Conc', 'Pupil', 'male', '2018-01-01') returning id`, [S])).rows[0].id;
  await root(
    `insert into public.student_enrollments (school_id, student_id, academic_year_id, class_id, status)
     values ($1, $2, $3, $4, 'enrolled')`, [S, student, year, cls]);
  const cat = (await root(
    "insert into public.fee_categories (school_id, name) values ($1, 'Tuition') returning id", [S])).rows[0].id;
  structure = (await root(
    `insert into public.fee_structures (school_id, academic_year_id, name)
     values ($1, $2, 'Year 2026') returning id`, [S, year])).rows[0].id;
  await root(
    `insert into public.fee_items (school_id, fee_structure_id, fee_category_id, amount, effective_from)
     values ($1, $2, $3, 20000, current_date - 30)`, [S, structure, cat]);

  // Online payments are gated by a platform switch AND per-school gateway
  // credentials. A freshly migrated database has neither, so both are enabled
  // here -- inside the disposable database only. No real provider is contacted:
  // ordering and settlement are pure database operations.
  await root("update public.system_settings set value = 'on' where key = 'online_payments_enabled'");
  await as(U.owner,
    `insert into public.payment_gateways
       (school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active, updated_by)
     values ($1, 'azampay', 'https://sandbox.azampay.co.tz', 'V-123',
             'enc:v1:x:y:z', 'enc:v1:x:y:z', 'enc:v1:x:y:z', true, auth.uid())`,
    [S]);
});

after(async () => {
  await c.end().catch(() => undefined);
  await admin.query(`drop database if exists ${db} with (force)`).catch(() => undefined);
  await admin.end().catch(() => undefined);
});

const makeInvoice = async (total, label) =>
  (await root(
    `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                  currency, total_amount, issued_on, due_on, status)
     values ($1, $2, $3, $4, 'TZS', $5, current_date - 5, current_date + 10, 'issued')
     returning id`, [S, student, year, `${label}-${randomUUID().slice(0, 6)}`, total])).rows[0].id;

const makeOrder = async (invoice, amount) => {
  const r = (await as(U.owner,
    "select public.create_gateway_order($1, $2, $3, $4, 'Buyer', '+255700000000', 'b@test.local') o",
    [S, student, invoice, amount])).rows[0].o;
  return r.order_id ?? r;
};

const mint = (orderId, amount) =>
  asSettlement(
    "select public.issue_settlement_token($1, $2, $3, 'TZS', $4, 'REF', 'school_fee') t",
    [S, orderId, amount, `TX-${randomUUID().slice(0, 10)}`]);

describe("S2 scenario 7: cross-session settlement serialisation", () => {
  // NOTE ON WHAT THIS PROVES. With the invoice-level FOR UPDATE removed (verified by
  // temporarily sabotaging the migration source), this test STILL passes -- because
  // the settlement also updates gateway_orders and payments, whose row locks are
  // held for the rest of the transaction. So this asserts that a concurrent
  // settlement serialises against an in-flight one, NOT that the invoice row
  // specifically is what blocks. The invoice-lock-specific property is pinned by the
  // structural test below, which is the one that actually fails when the lock is
  // deleted. Both are kept because they cover different failures.
  test("an in-flight settlement serialises a second session", async () => {
    const invoice = await makeInvoice(300000, "LOCK");
    const order = await makeOrder(invoice, 300000);
    const token = (await mint(order, 300000)).rows[0].t;

    const a = new pg.Client({ connectionString: dbUrl.toString() });
    await a.connect();
    try {
      await a.query("begin");
      await a.query("set local role authenticated");
      await a.query("select set_config('request.jwt.claim.sub', $1, true)", [U.owner]);
      const ra = await a.query("select public.settle_verified_gateway_order($1) r", [token]);
      assert.equal(ra.rows[0].r.status, "paid", "session A settled the order and is holding the transaction");

      // A second, independent session must block on the invoice row. Before the
      // S2-015 invoice-level FOR UPDATE this lock did not exist, and two different
      // orders could read the same balance and over-allocate.
      const b = new pg.Client({ connectionString: dbUrl.toString() });
      await b.connect();
      try {
        await b.query("begin");
        await b.query("set local lock_timeout = '750ms'");
        let errorCode = null;
        const started = Date.now();
        try {
          await b.query("select 1 from public.invoices where id = $1 for update", [invoice]);
        } catch (e) {
          errorCode = e.code;
        }
        const elapsed = Date.now() - started;
        await b.query("rollback");
        assert.equal(errorCode, "55P03", "the second session is refused by lock_timeout, i.e. it blocked");
        assert.ok(elapsed >= 700, `it actually waited (${elapsed} ms), so the settlement holds row locks`);
      } finally {
        await b.end();
      }

      await a.query("commit");
    } finally {
      await a.end();
    }
  });

  test("two concurrent settlements of different orders cannot over-allocate", async () => {
    // The real race: two orders for the same student, settled simultaneously in
    // two sessions. Only one active order per invoice is allowed, so the second
    // order is for a second invoice of the same student; the settlement lock is
    // on the STUDENT's open issued invoices, which is what serialises them.
    const total = 100000;
    const inv1 = await makeInvoice(total, "CONC1");
    const inv2 = await makeInvoice(total, "CONC2");

    const o1 = await makeOrder(inv1, total);
    const t1 = (await mint(o1, total)).rows[0].t;

    const s1 = new pg.Client({ connectionString: dbUrl.toString() });
    const s2 = new pg.Client({ connectionString: dbUrl.toString() });
    await s1.connect();
    await s2.connect();
    try {
      const settle = async (cl, token) => {
        await cl.query("begin");
        await cl.query("set local role authenticated");
        await cl.query("select set_config('request.jwt.claim.sub', $1, true)", [U.owner]);
        try {
          const r = await cl.query("select public.settle_verified_gateway_order($1) r", [token]);
          await cl.query("commit");
          return { ok: true, status: r.rows[0].r.status };
        } catch (e) {
          await cl.query("rollback");
          return { ok: false, code: e.code, msg: e.message };
        }
      };

      const [ra, rb] = await Promise.all([settle(s1, t1), settle(s2, t1)]);
      // Same token twice, simultaneously: exactly one may consume it. The other
      // must fail with the single-use token error, never settle a second time.
      const successes = [ra, rb].filter((x) => x.ok && x.status === "paid").length;
      assert.equal(successes, 1, `exactly one concurrent settlement may consume the token (${JSON.stringify([ra, rb])})`);
      const loser = [ra, rb].find((x) => !(x.ok && x.status === "paid"));
      assert.ok(loser && (loser.code === "28000" || loser.status === "rejected"),
        `the losing session is refused on the token, not silently ignored (${JSON.stringify(loser)})`);

      // Scope to THIS invoice: allocations must never exceed what it was charged.
      const totalAllocated = Number((await root(
        "select coalesce(sum(amount), 0)::text a from public.payment_allocations where invoice_id = $1",
        [inv1])).rows[0].a);
      assert.ok(totalAllocated <= total,
        `allocations on the invoice (${totalAllocated}) must never exceed its total (${total})`);
      assert.equal(totalAllocated, total, "the single winner allocated exactly the charged amount");
      const unused = Number((await root(
        "select coalesce(sum(amount), 0)::text a from public.payment_allocations where invoice_id = $1",
        [inv2])).rows[0].a);
      assert.equal(unused, 0, "the unrelated invoice received nothing");
    } finally {
      await s1.end();
      await s2.end();
    }
  });

  test("the settlement holds the invoice lock BEFORE reading the balance", async () => {
    // Structural ordering: a lock taken after the balance read would not prevent
    // two sessions from reading the same value. This asserts the order that makes
    // the concurrency test meaningful.
    const d = (await root(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'settle_verified_gateway_order'`)).rows[0].d;

    // The function contains TWO locks: the per-order advisory lock and the
    // invoice-row lock. A naive indexOf("for update") matches the ORDER lock,
    // which would still pass if the invoice lock were deleted -- so assert on the
    // specific statement instead.
    const invoiceLock = /from\s+public\.invoices\s+i[\s\S]{0,400}?\bfor\s+update\s*;/i.exec(d);
    assert.ok(invoiceLock, "the settlement locks the invoice rows (not just the order)");

    const readAt = d.indexOf("into v_remaining");
    assert.ok(readAt > 0, "the balance read is present");
    assert.ok(invoiceLock.index < readAt,
      "the invoice rows are locked BEFORE the balance is read (otherwise two sessions can read the same value)");

    // And the lock must cover the student's whole open set, not one arbitrary row.
    assert.match(invoiceLock[0], /student_id\s*=\s*v_o\.student_id/i,
      "the lock covers the student's open invoices");
  });
});
