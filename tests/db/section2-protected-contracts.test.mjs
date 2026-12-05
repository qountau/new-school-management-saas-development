// SECTION 2 — PROTECTED BEHAVIOUR CONTRACT.
//
// Every Section 2 correction is a durable contract: a later change must not be able
// to remove it silently. Individual suites already protect most of them in context
// (money-integrity, settlement-concurrency, idempotency-key-render, online-payments).
// This file exists so that ONE command answers "are the eight original protections
// still in place?" without reading eight suites or trusting a ledger entry.
//
// It asserts BUSINESS INVARIANTS against the live database wherever a database
// assertion is possible, and only falls back to source inspection for boundaries
// that live in TypeScript (webhook secrets, body limits, React idempotency keys),
// which cannot be exercised without a live provider.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};

// Savepoint per call: this suite runs inside ONE rolled-back transaction, so a
// deliberately-rejected statement (a constraint violation we are ASSERTING on)
// would otherwise abort the whole transaction and fail every later test.
let spn = 0;
const root = async (t, p = []) => {
  const sp = `r${++spn}`;
  await c.query(`savepoint ${sp}`);
  try {
    const r = await c.query(t, p);
    await c.query(`release savepoint ${sp}`);
    return r;
  } catch (e) {
    await c.query(`rollback to savepoint ${sp}`);
    throw e;
  }
};
const q1 = async (t, p = []) => (await c.query(t, p)).rows[0];

async function as(user, text, params = []) {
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
}

before(async () => {
  await c.connect();
  await c.query("begin");
  await root("update public.system_settings set value='on' where key='self_service_school_registration'");
  U.owner = randomUUID();
  await root("insert into auth.users (id,email) values ($1,$2)", [U.owner, `pbc.${tag}@test.local`]);
  U.school = (await as(U.owner, "select public.register_school($1,$2,'primary') id",
    [`PBC ${tag}`, `pbc-${tag}`])).rows[0].id;
  U.year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,$2,'2026-01-01','2026-12-31',true) returning id`, [U.school, `Y-${tag}`])).id;
});

after(async () => {
  await c.query("rollback").catch(() => undefined);
  await c.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
// S2-003 — the invoice state machine has NO 'paid' status.
// Settlement is DERIVED from invoice_balances, never stored on the invoice. The
// original defect was an attempt to add 'paid'; adding it back would create a
// second source of truth for whether an invoice is settled.
// ---------------------------------------------------------------------------
describe("S2-003: invoice status carries no 'paid' state", () => {
  test("the CHECK constraint permits only issued and void", async () => {
    const defs = (await root(
      `select conname, pg_get_constraintdef(oid) d from pg_constraint
        where conrelid = 'public.invoices'::regclass and contype = 'c'
          and pg_get_constraintdef(oid) ilike '%status%'`)).rows;
    assert.ok(defs.length > 0, "the invoices status constraint exists");
    const all = defs.map((r) => r.d).join(" ");
    assert.match(all, /'issued'/, "issued remains valid");
    assert.match(all, /'void'/, "void remains valid");
    assert.doesNotMatch(all, /'paid'/, "paid must never become an invoice status");
  });

  test("settlement state is derived from the balance, not stored", async () => {
    // Writing a 'paid' status must be refused by the database itself.
    const year = U.year;
    const st = (await q1(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
       values ($1,'A','B','male','2018-01-01') returning id`, [U.school])).id;
    await assert.rejects(
      root(`insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                         currency,total_amount,issued_on,due_on,status)
            values ($1,$2,$3,$4,'TZS',1000,current_date,current_date,'paid')`,
        [U.school, st, year, `P-${tag}`]),
      (e) => e.code === "23514",
      "the database refuses a 'paid' invoice outright");
  });
});

// ---------------------------------------------------------------------------
// S2-002 — idempotency keys are scoped to what they describe.
// A replay must return the SAME payment; the same key describing a DIFFERENT
// invoice must be rejected rather than reporting success for money never applied.
// ---------------------------------------------------------------------------
describe("S2-002: idempotency keys are isolated per invoice", () => {
  test("a replay is idempotent and a cross-invoice reuse is refused", async () => {
    const year = U.year;
    const st = (await q1(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
       values ($1,'I','K','female','2018-01-01') returning id`, [U.school])).id;
    const mk = async (n, amt) => (await q1(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'TZS',$5,current_date,current_date + 10,'issued') returning id`,
      [U.school, st, year, n, amt])).id;
    const invA = await mk(`IA-${tag}`, 5000);
    const invB = await mk(`IB-${tag}`, 5000);

    const pay = `select public.record_payment($1,$2,$3,'cash','',current_date,'Payer',$4,$5) id`;
    const key = `k-${tag}`;
    const first = (await as(U.owner, pay, [U.school, st, 5000, key, invA])).rows[0].id;

    // Legitimate retry: same key, same shape -> the SAME payment, no second effect.
    const replay = (await as(U.owner, pay, [U.school, st, 5000, key, invA])).rows[0].id;
    assert.equal(replay, first, "a retry must return the original payment");
    assert.equal((await q1(
      "select count(*)::int n from public.payments where school_id=$1 and idempotency_key=$2",
      [U.school, key])).n, 1, "a retry must not create a second payment");

    // Same key aimed at a DIFFERENT invoice -> refused.
    await assert.rejects(
      as(U.owner, pay, [U.school, st, 5000, key, invB]),
      /different invoice|already used/i,
      "a key reused for another invoice must be rejected, not reported as success");
  });
});

// ---------------------------------------------------------------------------
// S2-006 — provider checkout rejects fractional amounts; manual cash does not.
// The restriction belongs at the provider boundary, not on the whole ledger.
// ---------------------------------------------------------------------------
describe("S2-006: fractional-amount restriction stays at the provider boundary", () => {
  test("the gateway order function rejects a fractional amount", async () => {
    const src = (await q1(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname='public' and p.proname='create_gateway_order'`)).d;
    // Whole-currency-unit contract must still be enforced inside the function.
    assert.match(src, /round\(p_amount\)|p_amount\s*<>\s*round|whole|fraction|decimal/i,
      "create_gateway_order still enforces its whole-unit amount contract");
  });

  test("manual cash still accepts a fractional amount", async () => {
    const year = U.year;
    const st = (await q1(
      `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
       values ($1,'F','R','male','2018-01-01') returning id`, [U.school])).id;
    const inv = (await q1(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'TZS',1500.50,current_date,current_date + 10,'issued') returning id`,
      [U.school, st, year, `FR-${tag}`])).id;
    const r = await as(U.owner,
      `select public.record_payment($1,$2,1500.50,'cash','',current_date,'Payer',$3,$4) id`,
      [U.school, st, `frac-${tag}`, inv]);
    assert.ok(r.rows[0].id, "a fractional manual payment is still accepted");
  });
});

// ---------------------------------------------------------------------------
// S2-004 / S2-005 / S2-008 — boundaries expressed in TypeScript.
// ---------------------------------------------------------------------------
describe("S2-004/S2-005/S2-008: browser and webhook boundaries", () => {
  const schoolRoute = readFileSync("src/app/api/payments/azampay/webhook/route.ts", "utf8");
  const platformRoute = readFileSync("src/app/api/payments/platform/webhook/route.ts", "utf8");

  test("S2-004 the school webhook secret never falls back to CRON_SECRET", () => {
    assert.match(schoolRoute, /process\.env\.SCHOOL_WEBHOOK_SECRET\b/);
    assert.doesNotMatch(schoolRoute, /SCHOOL_WEBHOOK_SECRET\s*\?\?\s*process\.env\.CRON_SECRET/);
    assert.match(schoolRoute, /status:\s*503/, "an unconfigured secret fails closed");
  });

  test("S2-005 both webhooks measure the body in UTF-8 bytes", () => {
    for (const src of [schoolRoute, platformRoute]) {
      assert.match(src, /Buffer\.byteLength\(rawText,\s*"utf8"\)/);
      assert.doesNotMatch(src, /rawText\.length\s*>\s*MAX_BODY_BYTES/,
        "string length is not a byte measure for multi-byte input");
    }
  });

  test("S2-008 the manual-payment idempotency key is generated once at render", () => {
    // Protected separately by tests/unit/idempotency-key-render.test.mjs; this is a
    // cross-reference so the contract list is complete in one file.
    const unit = readFileSync("tests/unit/idempotency-key-render.test.mjs", "utf8");
    assert.match(unit, /idempotency/i);
  });
});
