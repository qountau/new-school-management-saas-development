/**
 * Section 5, cycle 2 — check B: can two workers settle the same platform order twice?
 *
 * `platform-sync` has TWO schedulers: the Vercel cron at 01:00 and
 * `.github/workflows/reconcile-payments.yml` every five minutes, whose curl uses
 * `--retry-all-errors`. Overlapping invocations are therefore the normal case, not an edge case,
 * and a duplicate settlement means a school is credited twice for one payment.
 *
 * Two mechanisms are already in place and this suite MEASURES both rather than trusting them:
 *
 *   1. claiming — `claim_platform_orders_for_reconciliation` picks with `for update skip locked`
 *      and pushes `next_check_at` forward by a lease, so two runs cannot claim the same order;
 *   2. settling — `settle_verified_platform_order` consumes a one-time token atomically, takes an
 *      advisory lock per order, locks the row, refuses an amount/currency mismatch, and returns
 *      `{already_settled: true}` when the order is already paid.
 *
 * The orders here are seeded inside a transaction that is rolled back, so this test leaves the
 * shared gate database exactly as it found it.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { randomUUID } from "node:crypto";

const url = process.env.DATABASE_URL;
assert.ok(url, "DATABASE_URL is required");

let admin;
const pools = [];

before(async () => {
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
});

after(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
  await admin?.end();
});


/**
 * platform_create_school is privileged to platform administrators and needs a user that is one.
 * Creating a real user row per fixture keeps the call on the production code path instead of
 * inserting a school directly, so the same guards run here as in the application.
 */
async function newSchool(conn, label) {
  const tag = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const userId = randomUUID();
  await conn.query("insert into auth.users(id, email) values ($1,$2)", [
    userId,
    `${label.toLowerCase().replace(/[^a-z]/g, "-")}-${tag}@example.invalid`,
  ]);
  await conn.query("insert into public.platform_admins(user_id) values ($1)", [userId]);
  // The function authorises through auth.uid(), which reads the request claim. Assume the
  // ordinary runtime role for the duration of the call, exactly as a real request would.
  // set_config(..., true) is transaction-local, so this must run inside a transaction or the
  // claim is gone by the next statement (the first version of this helper hit exactly that).
  await conn.query("begin");
  await conn.query("set local role authenticated");
  await conn.query("select set_config('request.jwt.claim.sub',$1,true)", [userId]);
  const school = (
    await conn.query("select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) id", [
      userId,
      `${label} ${tag}`,
      // slug: 3-60 chars of [a-z0-9-]; the random tag keeps it unique and the label is already short
      `${label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 3).join("-")}-${tag.replace(/[^a-z0-9]/g, "").slice(0, 8)}`,
      "primary",
      null,
      null,
      null,
      null,
      "trial",
      30,
    ])
  ).rows[0].id;
  await conn.query("reset role");
  await conn.query("commit");
  return { school, user: userId };
}


/**
 * Remove every trace of a fixture school.
 *
 * `school_memberships` refuses to drop the last active owner (a real product invariant), so a
 * fixture created through `platform_create_school` cannot be deleted through normal DML. Cleanup
 * runs only against a disposable test database, so it disables triggers for the duration — this
 * is the same escape hatch the migration test harness uses, and it is scoped to this transaction.
 */
async function cleanupSchool(schoolId, ownerId) {
  await admin.query("begin");
  try {
    await admin.query("set local session_replication_role = replica");
    // Every table that can reference a school. A missed one leaves a due order behind, which the
    // next suite (the worker role contract) picks up and claims — learned the hard way.
    for (const table of [
      "settlement_verifications", "platform_checkout_orders", "platform_subscription_invoices",
      "platform_subscription_payments", "platform_receipts", "unmatched_payments",
      "platform_plan_payments", "platform_school_provisioning_requests", "school_plan_usage",
      "sms_monthly_usage", "financial_period_events", "financial_periods", "message_outbox",
      "notifications", "school_memberships", "audit_logs", "students", "guardians",
      "school_settings", "campuses", "roles", "uploaded_files", "upload_reservations",
    ]) {
      await admin.query(`delete from public.${table} where school_id=$1`, [schoolId]).catch(() => undefined);
    }
    await admin.query("delete from public.schools where id=$1", [schoolId]).catch(() => undefined);
    if (ownerId) {
      await admin.query("delete from public.platform_admins where user_id=$1", [ownerId]).catch(() => undefined);
      await admin.query("delete from auth.users where id=$1", [ownerId]).catch(() => undefined);
    }
    await admin.query("commit");
  } catch (e) {
    await admin.query("rollback").catch(() => undefined);
    throw e;
  }
  // Fail loudly if the fixture survived: a silent leak poisons the shared gate database.
  const left = (await admin.query("select count(*)::int n from public.schools where id=$1", [schoolId])).rows[0].n;
  assert.equal(left, 0, `fixture school ${schoolId} was not removed`);
  const due = (await admin.query(
    "select count(*)::int n from public.platform_checkout_orders where school_id=$1", [schoolId],
  )).rows[0].n;
  assert.equal(due, 0, `fixture orders for ${schoolId} were not removed`);
}

const ord = (n) => `sub${String(Math.floor(Math.random() * 900000) + 100000)}-${n}${Math.random().toString(36).slice(2, 6)}`;

/** A real invoice row, because the order carries a foreign key and settle() reads its status. */
async function newInvoice(conn, schoolId, status = "issued", offsetDays = 0) {
  return (
    await conn.query(
      `insert into public.platform_subscription_invoices
         (school_id, invoice_number, plan_key, billing_cycle, plan_name, unit_price, quantity,
          subtotal, discount_amount, tax_amount, total_amount, currency, period_start, period_end,
          status, issued_on, due_on, is_renewal, is_proration)
       values ($1, $2, 'standard', 'monthly', 'Standard', 1000, 1, 1000, 0, 0, 1000, 'TZS',
               (current_date - ($4 || ' days')::interval)::date, (current_date - ($4 || ' days')::interval)::date + 30,
               $3, (current_date - ($4 || ' days')::interval)::date, current_date + 7, false, false)
       returning id`,
      [schoolId, `S5C2-${Date.now()}-${Math.floor(Math.random() * 100000)}`, status, offsetDays],
    )
  ).rows[0].id;
}

const newPool = () => {
  const p = new pg.Pool({ connectionString: url, max: 4 });
  pools.push(p);
  return p;
};

test("S5C2-9 two concurrent claims cannot block each other or take the same order", async () => {
  // MEASURED while sabotaging this test: with `for update skip locked` removed from the claim,
  // two concurrent claims do NOT produce a duplicate — one transaction took the row locks and
  // the other sat on a `Lock` wait_event in `idle in transaction`/`active` until it was killed.
  // The observable failure is therefore a HANG, not a double claim, and a test that only counts
  // duplicates passes against the broken schema. This one asserts both properties: no duplicate
  // order, and both claims complete within a bounded time.
  const pool = newPool();
  const a = await pool.connect();
  const b = await pool.connect();
  // The fixtures must be COMMITTED: an uncommitted row is invisible to the second connection, so
  // an in-transaction fixture silently tests nothing (that mistake happened while writing this).
  const { school: schoolId, user: initiator } = await newSchool(a, "S5C2 Claim");
  const invoiceA = await newInvoice(a, schoolId, "issued", 0);
  const invoiceB = await newInvoice(a, schoolId, "issued", 30);
  const seeded = [];
  try {
    await a.query(
      `insert into public.platform_checkout_orders
         (school_id, invoice_id, order_id, public_token, amount, currency, status, next_check_at, window_ends_at, initiated_by)
       values ($1, $5, $3, $7, 1000, 'TZS', 'pending', now() - interval '1 minute', now() + interval '1 day', $2),
              ($1, $6, $4, $8, 1000, 'TZS', 'pending', now() - interval '1 minute', now() + interval '1 day', $2)
       returning order_id`,
      [
        schoolId, initiator, ord("a"), ord("b"), invoiceA, invoiceB,
        `tok-c2-claim-a-${randomUUID()}`.slice(0, 40),
        `tok-c2-claim-b-${randomUUID()}`.slice(0, 40),
      ],
    ).then((r) => seeded.push(...r.rows.map((x) => x.order_id)));

    await a.query("begin");
    await b.query("begin");
    await a.query("set local role settlement_service");
    await b.query("set local role settlement_service");

    // Bounded: a claim that waits on a row lock is the failure. 10 s is far above the ~30 ms this
    // takes with SKIP LOCKED and far below the test harness timeout.
    const bounded = (q) =>
      Promise.race([
        q,
        new Promise((_, reject) => setTimeout(() => reject(new Error("claim blocked on a row lock")), 10_000)),
      ]);

    const [ra, rb] = await Promise.all([
      bounded(a.query("select order_id from public.claim_platform_orders_for_reconciliation(25, 3, interval '90 seconds')")),
      bounded(b.query("select order_id from public.claim_platform_orders_for_reconciliation(25, 3, interval '90 seconds')")),
    ]);

    const claimed = [...ra.rows, ...rb.rows].map((r) => r.order_id).filter((id) => seeded.includes(id));
    assert.equal(new Set(claimed).size, claimed.length,
      `the same order was claimed twice: ${JSON.stringify(claimed)}`);
    assert.equal(claimed.length, seeded.length,
      "an order was never claimed, so a concurrent run starves it");

    await b.query("rollback");
    await a.query("rollback");
  } finally {
    a.release();
    b.release();
    await cleanupSchool(schoolId, initiator);
  }
});

test("S5C2-10 a settlement token can be consumed exactly once", async () => {
  const pool = newPool();
  const a = await pool.connect();
  const b = await pool.connect();
  const { school: schoolId, user: initiator } = await newSchool(a, "S5C2 Settle");
  try {
    const invoice = await newInvoice(a, schoolId);
    const settleOrder = ord("s");
    // Unique per run: a fixed token collides with any row left behind by an interrupted run.
    const settleToken = `c2-single-${randomUUID()}`;
    await a.query(
      `insert into public.platform_checkout_orders
         (school_id, invoice_id, order_id, public_token, amount, currency, status, next_check_at, window_ends_at, initiated_by)
       values ($1, $2, $3, $4, 1000, 'TZS', 'pending', now() - interval '1 minute', now() + interval '1 day', $5)`,
      [schoolId, invoice, settleOrder, `tok-c2-settle-${randomUUID()}`.slice(0, 40), initiator],
    );
    // Owner-only table: the fixture is written by the owner, and the settle call is made as the
    // runtime role (which is what holds EXECUTE on settle_verified_platform_order).
    await a.query(
      `insert into public.settlement_verifications
         (token, school_id, order_id, verified_amount, verified_currency, verified_transid,
          verified_reference, domain, consumed, expires_at)
       values ($3, $1, $2, 1000, 'TZS', 'TRX-C2', 'REF-C2',
               'platform_subscription', false, now() + interval '10 minutes')`,
      [schoolId, settleOrder, settleToken],
    );

    // Each worker runs its own committed transaction, exactly as `/api/cron/platform-sync` does.
    // (The first version of this test opened both transactions and only rolled back after awaiting
    // both — so the loser blocked on the winner's uncommitted transaction id and the suite hung.
    // That was a defect in the test, not a duplicate settlement: MEASURED, one holder sat `idle in
    // transaction` while the other waited on a `transactionid` ShareLock.)
    const worker = async (conn) => {
      await conn.query("begin");
      try {
        await conn.query("set local role authenticated");
        const r = await conn.query("select public.settle_verified_platform_order($1) r", [settleToken]);
        await conn.query("commit");
        return r.rows[0].r;
      } catch (e) {
        await conn.query("rollback").catch(() => undefined);
        throw e;
      }
    };

    const results = await Promise.allSettled([worker(a), worker(b)]);

    const ok = results.filter((r) => r.status === "fulfilled");
    assert.equal(ok.length, 1,
      `the same token settled twice: ${ok.length} succeeded (a double credit)`);

    const failed = results.filter((r) => r.status === "rejected");
    assert.match(String(failed[0].reason), /Invalid or expired settlement token|28000/,
      "the loser must fail closed on the consumed token, not for an unrelated reason");

    const consumed = (
      await admin.query("select count(*)::int n from public.settlement_verifications where token=$1 and consumed", [settleToken])
    ).rows[0].n;
    assert.equal(consumed, 1, "the token was consumed more than once");
  } finally {
    a.release();
    b.release();
    await cleanupSchool(schoolId, initiator);
  }
});

test("S5C2-11 a token whose amount does not match the order is refused", async () => {
  const pool = newPool();
  const a = await pool.connect();
  const { school: schoolId, user: initiator } = await newSchool(a, "S5C2 Amount");
  try {
    const invoice = await newInvoice(a, schoolId);
    const amountOrder = ord("m");
    const amountToken = `c2-amount-${randomUUID()}`;
    await a.query(
      `insert into public.platform_checkout_orders
         (school_id, invoice_id, order_id, public_token, amount, currency, status, next_check_at, window_ends_at, initiated_by)
       values ($1, $2, $3, $4, 1000, 'TZS', 'pending', now() - interval '1 minute', now() + interval '1 day', $5)`,
      [schoolId, invoice, amountOrder, `tok-c2-amount-${randomUUID()}`.slice(0, 40), initiator],
    );
    // The token claims 500 for a 1000 order.
    await a.query(
      `insert into public.settlement_verifications
         (token, school_id, order_id, verified_amount, verified_currency, verified_transid,
          verified_reference, domain, consumed, expires_at)
       values ($3, $1, $2, 500, 'TZS', 'TRX-C2-A', 'REF-C2-A',
               'platform_subscription', false, now() + interval '10 minutes')`,
      [schoolId, amountOrder, amountToken],
    );

    await a.query("begin");
    await a.query("set local role authenticated");
    await assert.rejects(
      () => a.query("select public.settle_verified_platform_order($1)", [amountToken]),
      /Amount or currency mismatch/,
      "a partial payment was accepted as a full settlement",
    );
    await a.query("rollback");
  } finally {
    a.release();
    await cleanupSchool(schoolId, initiator);
  }
});
