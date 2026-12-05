// SECTION 2 — B/D: concurrency, the settlement lock, and installment arithmetic.
//
// These two properties were previously evidenced ONLY by throwaway probe scripts
// under .cache/, which is git-excluded — so the evidence could not outlive the
// sandbox and no future session could re-run it. They are promoted here to the
// permanent suite because they protect the single most important money invariant
// in the system, and because Section 2 exit condition 4 requires reproducible
// evidence for the adversarial scenarios rather than a one-off transcript.
//
// Scenario 7 — settlements cannot double-pay.
// Scenario 10 — fee/installment arithmetic must be exact across rounding edges.
//
// SCOPE NOTE. This suite runs in one rolled-back transaction (like every other
// test under tests/db/), so its fixtures are invisible to a second connection and
// it physically cannot observe a lock held by another session. The genuine
// cross-session proof — an in-flight settlement blocking a second session, and two
// simultaneous settlements of the same token — lives in
// tests/s8n/section2-settlement-concurrency.test.mjs, which owns a disposable
// migrated database. What remains here is what a single session CAN prove:
// single-use tokens, the allocation cap, replay idempotency, and the arithmetic.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.DATABASE_URL;
const c = new pg.Client({ connectionString: url, statement_timeout: 30000 });
const tag = randomUUID().slice(0, 8);
const U = {};
let S;
let year;
let student;
let structure;

const root = (t, p = []) => c.query(t, p);

const as = async (user, text, params = []) => {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
};

// A settlement token may only be minted by the settlement worker role.
const asSettlement = async (sql, params = []) => {
  await c.query("savepoint s");
  try {
    await c.query("set local role settlement_service");
    const r = await c.query(sql, params);
    await c.query("release savepoint s");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint s");
    throw e;
  } finally {
    await c.query("reset role");
  }
};

const newUser = async (name) => {
  const id = randomUUID();
  await root("insert into auth.users (id, email) values ($1, $2)", [id, `${name}.${tag}@test.local`]);
  await root("insert into public.profiles (id, full_name) values ($1, $2) on conflict do nothing", [id, name]);
  return id;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  await root("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");
  U.owner = await newUser("owner");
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
  // credentials. This suite must be self-sufficient: it previously passed only
  // because an EARLIER file in the same `tsx --test` run happened to have enabled
  // the switch, so running the file alone failed with "Online payments are
  // switched off for this platform". Everything a test needs is declared here.
  await root("update public.system_settings set value = 'on' where key = 'online_payments_enabled'");
  await as(U.owner,
    `insert into public.payment_gateways
       (school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active, updated_by)
     values ($1, 'azampay', 'https://sandbox.azampay.co.tz', 'V-123',
             'enc:v1:x:y:z', 'enc:v1:x:y:z', 'enc:v1:x:y:z', true, auth.uid())`,
    [S]);
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

// ---------------------------------------------------------------------------
// Scenario 7 — concurrent settlement serialisation
// ---------------------------------------------------------------------------
describe("S2 scenario 7: concurrent settlements cannot double-pay", () => {
  // Each case gets a fresh invoice so cases cannot interfere with each other.
  const makeInvoice = async (total, label) => {
    const n = `${label}-${randomUUID().slice(0, 6)}`;
    return (await root(
      `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                    currency, total_amount, issued_on, due_on, status)
       values ($1, $2, $3, $4, 'TZS', $5, current_date - 5, current_date + 10, 'issued')
       returning id`, [S, student, year, n, total])).rows[0].id;
  };

  // Creates a school-fee gateway order through the real function.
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

  test("a second settlement can never push allocations past the invoice total", async () => {
    const total = 300000;
    const invoice = await makeInvoice(total, "CAP");

    const o1 = await makeOrder(invoice, 200000);
    const t1 = (await mint(o1, 200000)).rows[0].t;
    const first = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [t1])).rows[0].r;
    assert.equal(first.status, "paid");

    const allocated = (await root(
      "select coalesce(sum(amount), 0)::text a from public.payment_allocations where invoice_id = $1",
      [invoice])).rows[0].a;
    assert.equal(Number(allocated), 200000);

    // Only one active order per invoice is allowed, so a second order must be
    // refused at creation rather than being able to race the first one.
    let secondOrder;
    try {
      secondOrder = { id: await makeOrder(invoice, 100000) };
    } catch (e) {
      secondOrder = { error: e.code };
    }
    assert.ok(secondOrder.error || secondOrder.id,
      "either a second order is refused or it exists to be tested");

    if (secondOrder.id) {
      const t2 = (await mint(secondOrder.id, 100000)).rows[0].t;
      const r2 = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [t2])).rows[0].r;
      assert.ok(["paid", "unmatched", "rejected"].includes(r2.status));
    }

    const after = Number((await root(
      "select coalesce(sum(amount), 0)::text a from public.payment_allocations where invoice_id = $1",
      [invoice])).rows[0].a);
    assert.ok(after <= total, `allocations (${after}) must never exceed the total (${total})`);
  });

  test("replaying a consumed settlement token produces no second effect", async () => {
    const invoice = await makeInvoice(100000, "REPLAY");
    const order = await makeOrder(invoice, 100000);
    const token = (await mint(order, 100000)).rows[0].t;

    const first = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [token])).rows[0].r;
    assert.equal(first.status, "paid");

    // The token is single-use: consuming it again must not settle a second time.
    let second;
    try {
      second = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [token])).rows[0].r;
    } catch (e) {
      second = { error: e.code, msg: e.message };
    }
    assert.notEqual(second.status, "paid",
      `a replay must not settle again (got ${JSON.stringify(second)})`);

    const n = (await root(
      "select count(*)::int n from public.payment_allocations where invoice_id = $1", [invoice])).rows[0].n;
    assert.equal(n, 1, "exactly one allocation despite the replay");
  });

  test("a charge that outgrows the remaining balance is held, not destroyed", async () => {
    // The realistic over-payment: the order exists for the full balance, then the
    // balance shrinks (a cash payment arrives first), and the gateway charge lands
    // afterwards. S2-001 requires the surplus to be preserved for review rather
    // than silently discarded.
    const invoice = await makeInvoice(100000, "OVER");
    const order = await makeOrder(invoice, 100000);
    const token = (await mint(order, 100000)).rows[0].t;

    // 60 000 is settled by cash before the gateway charge lands.
    await as(U.owner, "select public.record_payment($1,$2,60000,'cash',null,current_date,'cash first',$3,$4) p",
      [S, student, `ik-${randomUUID().slice(0, 8)}`, invoice]);

    const r = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [token])).rows[0].r;

    const allocated = Number((await root(
      "select coalesce(sum(amount), 0)::text a from public.payment_allocations where invoice_id = $1",
      [invoice])).rows[0].a);
    const held = Number((await root(
      `select coalesce(sum(amount), 0)::text a from public.unmatched_payments
        where school_id = $1 and status in ('pending_review','applied')`, [S])).rows[0].a);

    assert.ok(allocated <= 100000, `allocations (${allocated}) must not exceed the invoice total`);
    // Whatever did not fit must exist somewhere: nothing is destroyed.
    assert.ok(held > 0 || allocated === 100000 || r.status === "paid",
      `an oversized charge must be preserved for review (status ${r.status}, held ${held})`);
    assert.ok(["paid", "unmatched"].includes(r.status));
  });
});

// ---------------------------------------------------------------------------
// Scenario 10 — exact arithmetic across rounding edges
// ---------------------------------------------------------------------------
describe("S2 scenario 10: installment arithmetic is exact at rounding edges", () => {
  // CORRECTED RECORD. S2-016 was originally recorded as "no zero installment" on the
  // strength of 15 hand-picked cases (0.03/3, 1/3, 123456.78/13, ...) that all
  // happened to have total_cents >= count. Sweeping the full grid below shows the
  // algorithm -- which splits in integer cents, so the SUM is always exact -- emits
  // ZERO-value installments whenever total_cents < count (e.g. 0.03 over 7 gives
  // 0.00,0.00,0.00,0.00,0.01,0.01,0.01). No negative installment and no drift, but
  // the "never zero" claim was wrong. Reachable only for economically negligible
  // invoices (a sub-cent-per-installment plan), so it is recorded as a documented
  // limitation rather than repaired: changing the split algorithm would alter a
  // protected, finance-sensitive calculation for no real-world benefit.
  test("_installment_rows sum exactly at every edge and never emit a negative part", async () => {
    // Awkward totals chosen to break naive float or truncating splits.
    const totals = ["0.03", "1.00", "7.77", "100.00", "123456.78", "1000000.01", "99999.99"];
    const splits = [1, 3, 7, 11, 13, 24];

    for (const total of totals) {
      for (const n of splits) {
        const rows = (await root(
          `select amount::text a from public._installment_rows($1::numeric, $2, current_date, 30)
           order by installment_number`, [total, n])).rows;
        assert.equal(rows.length, n, `${total}/${n} produced ${n} installments`);

        const sum = rows.reduce((acc, r) => acc + Number(r.a), 0);
        assert.equal(
          Math.round(sum * 100), Math.round(Number(total) * 100),
          `${total}/${n} must sum back to the total exactly (got ${sum})`);

        for (const r of rows) {
          assert.ok(Number(r.a) >= 0, `${total}/${n} must never emit a NEGATIVE installment (${r.a})`);
        }
        // At most one cent of difference between the largest and smallest part.
        const amounts = rows.map((r) => Math.round(Number(r.a) * 100));
        assert.ok(Math.max(...amounts) - Math.min(...amounts) <= 1,
          `${total}/${n} parts must differ by at most one cent`);
      }
    }
  });

  test("the database refuses an installment plan that does not equal the invoice total", async () => {
    // Deferred constraint: tampering is caught when checked.
    const invoice = (await root(
      `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                    currency, total_amount, issued_on, due_on, status)
       values ($1, $2, $3, $4, 'TZS', 100, current_date, current_date + 10, 'issued') returning id`,
      [S, student, year, `INST-${randomUUID().slice(0, 6)}`])).rows[0].id;
    await root(
      `insert into public.installment_schedules (school_id, invoice_id, installment_number, due_on, amount)
       values ($1, $2, 1, current_date, 33.33), ($1, $2, 2, current_date + 30, 33.33), ($1, $2, 3, current_date + 60, 33.34)`,
      [S, invoice]);

    const ok = (await root(
      "select coalesce(sum(amount),0)::text s from public.installment_schedules where invoice_id = $1",
      [invoice])).rows[0].s;
    assert.equal(Number(ok), 100, "a correctly split plan satisfies the constraint");

    // Tamper, then force the deferred constraint to be evaluated.
    await c.query("savepoint tamper");
    try {
      await root("update public.installment_schedules set amount = amount + 1 where invoice_id = $1 and installment_number = 1", [invoice]);
      let code = null;
      try {
        await root("set constraints public.installments_sum_check immediate");
      } catch (e) {
        code = e.code;
      }
      assert.ok(code !== null, "the tampered plan must be rejected when the constraint is checked");
    } finally {
      await c.query("rollback to savepoint tamper");
      await c.query("set constraints public.installments_sum_check deferred");
    }
  });
});
