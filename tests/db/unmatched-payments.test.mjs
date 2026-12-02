// Comprehensive tests for unmatched payment resolution
// Tests the enhanced validation in resolve_unmatched_payment()

import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let schoolA, studentA, yearA, invoiceA, unmatchedPaymentId, validPaymentId;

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

const root = (text, params = []) => c.query(text, params);
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));

const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

let paymentSeq = 0;
async function createAllocatedPayment(invoiceId, amount, currency = "TZS") {
  paymentSeq += 1;
  const paymentId = (await root(
    `insert into public.payments
       (school_id, student_id, amount, currency, method, status, reference, idempotency_key, recorded_by)
     values ($1, $2, $3, $4, 'mobile_money', 'confirmed', $5, $6, $7)
     returning id`,
    [schoolA, studentA, amount, currency, `TX-${tag}-${paymentSeq}`, `unmatched-${tag}-${paymentSeq}`, U.finance]
  )).rows[0].id;
  await root(
    "insert into public.payment_allocations (school_id, payment_id, invoice_id, amount) values ($1, $2, $3, $4)",
    [schoolA, paymentId, invoiceId, amount]
  );
  return paymentId;
}

before(async () => {
  await c.connect();
  await c.query("begin");

  // Create test users
  for (const n of ["admin", "owner", "finance"]) U[n] = await newUser(n);

  // Make admin a platform admin
  await root("insert into public.platform_admins (user_id) values ($1)", [U.admin]);

  // Register a school
  await root("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");
  schoolA = (await as(U.owner, "select public.register_school($1,$2,'primary')", [`Test School ${tag}`, `test-${tag}`])).rows[0].register_school;

  // Grant finance permission
  await root(
    "insert into public.school_memberships (school_id, user_id, status) values ($1, $2, 'active')",
    [schoolA, U.finance]
  );
  await root(
    "insert into public.membership_roles (membership_id, role_id, school_id) select m.id, r.id, $1 from public.school_memberships m cross join public.roles r where m.school_id = $1 and m.user_id = $2 and r.school_id = $1 and r.key = 'accountant'",
    [schoolA, U.finance]
  );

  studentA = (await as(U.owner,
    "insert into public.students (school_id, first_name, last_name, gender, date_of_birth) values ($1, 'Test', 'Student', 'female', '2018-05-05') returning id",
    [schoolA]
  )).rows[0].id;

  yearA = (await as(U.owner,
    "insert into public.academic_years (school_id, name, starts_on, ends_on, is_current) values ($1, '2026', '2026-01-01', '2026-12-31', true) returning id",
    [schoolA]
  )).rows[0].id;

  // Create an invoice
  invoiceA = (await root(
    "insert into public.invoices (school_id, student_id, academic_year_id, invoice_number, total_amount, currency, status, due_on) values ($1, $2, $3, $4, 50000, 'TZS', 'issued', now() + interval '30 days') returning id",
    [schoolA, studentA, yearA, `INV-${tag}-001`]
  )).rows[0].id;

  // Create an unmatched payment
  unmatchedPaymentId = (await root(
    "insert into public.unmatched_payments (domain, school_id, order_id, invoice_id, amount, currency, expected_amount, expected_currency, provider_amount, provider_currency, evidence_status, evidence_source, evidence_confirmed_at, reason, status) values ('school_fee', $1, $2, $3, 50000, 'TZS', 50000, 'TZS', 50000, 'TZS', 'provider_confirmed', 'provider_api', now(), 'amount_mismatch', 'pending_review') returning id",
    [schoolA, `pay260101-${tag}`, invoiceA]
  )).rows[0].id;

  // Create a valid payment for the invoice
  validPaymentId = await createAllocatedPayment(invoiceA, 50000);
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("Unmatched Payment Resolution Validation", () => {
  test("Rejects payment from different invoice", async () => {
    // Create payment for different invoice
    const otherInvoice = (await root(
      "insert into public.invoices (school_id, student_id, academic_year_id, invoice_number, total_amount, currency, status, due_on) values ($1, $2, $3, $4, 50000, 'TZS', 'issued', now() + interval '30 days') returning id",
      [schoolA, studentA, yearA, `INV-${tag}-002`]
    )).rows[0].id;

    const wrongPayment = await createAllocatedPayment(otherInvoice, 50000);

    await denied(
      as(U.finance,
        "select public.resolve_unmatched_payment($1, 'applied', 'Test resolution note', $2)",
        [unmatchedPaymentId, wrongPayment]
      ),
      /does not belong to this invoice/i
    );
  });

  test("Rejects payment with wrong amount", async () => {
    const wrongAmountPayment = await createAllocatedPayment(invoiceA, 40000);

    await denied(
      as(U.finance,
        "select public.resolve_unmatched_payment($1, 'applied', 'Test resolution note', $2)",
        [unmatchedPaymentId, wrongAmountPayment]
      ),
      /verified provider evidence/i
    );
  });

  test("Rejects payment with wrong currency", async () => {
    const wrongCurrencyPayment = await createAllocatedPayment(invoiceA, 50000, "USD");

    await denied(
      as(U.finance,
        "select public.resolve_unmatched_payment($1, 'applied', 'Test resolution note', $2)",
        [unmatchedPaymentId, wrongCurrencyPayment]
      ),
      /verified provider evidence/i
    );
  });

  test("Rejects expected values that have no provider-confirmed provenance",async()=>{const unverified=(await root(`insert into public.unmatched_payments(domain,school_id,order_id,invoice_id,amount,currency,expected_amount,expected_currency,provider_amount,provider_currency,evidence_status,evidence_source,reason,status) values('school_fee',$1,$2,$3,50000,'TZS',50000,'TZS',null,null,'unverified','provider_api','amount_mismatch','pending_review') returning id`,[schoolA,`pay260101-${tag}-unverified`,invoiceA])).rows[0].id;const payment=await createAllocatedPayment(invoiceA,50000);await denied(as(U.finance,"select public.resolve_unmatched_payment($1,'applied','Expected values are not evidence',$2)",[unverified,payment]),/not verified/i);const row=(await root("select status,provider_amount,evidence_status from public.unmatched_payments where id=$1",[unverified])).rows[0];assert.deepEqual(row,{status:"pending_review",provider_amount:null,evidence_status:"unverified"});});

  test("finance users cannot forge provider evidence by directly updating review rows",async()=>{await denied(as(U.finance,"update public.unmatched_payments set provider_amount=50000,provider_currency='TZS',evidence_status='provider_confirmed',evidence_confirmed_at=now() where id=$1",[unmatchedPaymentId]),/permission denied/i);});

  test("Rejects payment already used for another resolution", async () => {
    // Create another unmatched payment
    const unmatched2 = (await root(
      "insert into public.unmatched_payments (domain, school_id, order_id, invoice_id, amount, currency, expected_amount, expected_currency, provider_amount, provider_currency, evidence_status, evidence_source, evidence_confirmed_at, reason, status) values ('school_fee', $1, $2, $3, 50000, 'TZS', 50000, 'TZS', 50000, 'TZS', 'provider_confirmed', 'provider_api', now(), 'amount_mismatch', 'pending_review') returning id",
      [schoolA, `pay260101-${tag}-2`, invoiceA]
    )).rows[0].id;

    // Resolve first one with the payment
    await as(U.finance,
      "select public.resolve_unmatched_payment($1, 'applied', 'First resolution note', $2)",
      [unmatchedPaymentId, validPaymentId]
    );

    // Try to use same payment for second resolution
    await denied(
      as(U.finance,
        "select public.resolve_unmatched_payment($1, 'applied', 'Second resolution note', $2)",
        [unmatched2, validPaymentId]
      ),
      /already used/i
    );
  });

  test("Accepts valid payment for correct invoice", async () => {
    // Create fresh unmatched payment and valid payment
    const unmatched3 = (await root(
      "insert into public.unmatched_payments (domain, school_id, order_id, invoice_id, amount, currency, expected_amount, expected_currency, provider_amount, provider_currency, evidence_status, evidence_source, evidence_confirmed_at, reason, status) values ('school_fee', $1, $2, $3, 50000, 'TZS', 50000, 'TZS', 50000, 'TZS', 'provider_confirmed', 'provider_api', now(), 'amount_mismatch', 'pending_review') returning id",
      [schoolA, `pay260101-${tag}-3`, invoiceA]
    )).rows[0].id;

    const validPayment2 = await createAllocatedPayment(invoiceA, 50000);

    const result = (await as(U.finance,
      "select public.resolve_unmatched_payment($1, 'applied', 'Valid resolution note', $2)",
      [unmatched3, validPayment2]
    )).rows[0].resolve_unmatched_payment;

    assert.equal(result.status, "applied");

    // Verify the unmatched payment was updated
    const updated = (await root(
      "select status, resolved_payment_id from public.unmatched_payments where id = $1",
      [unmatched3]
    )).rows[0];

    assert.equal(updated.status, "applied");
    assert.equal(updated.resolved_payment_id, validPayment2);
  });

  test("Requires minimum note length", async () => {
    await denied(
      as(U.finance,
        "select public.resolve_unmatched_payment($1, 'dismissed', 'No', null)",
        [unmatchedPaymentId]
      ),
      /at least 5 characters/i
    );
  });

  test("Rejects invalid resolution status", async () => {
    await denied(
      as(U.finance,
        "select public.resolve_unmatched_payment($1, 'invalid_status', 'Valid resolution note', null)",
        [unmatchedPaymentId]
      ),
      /invalid resolution/i
    );
  });

  test("Requires authentication", async () => {
    await denied(
      as(null,
        "select public.resolve_unmatched_payment($1, 'dismissed', 'Valid resolution note', null)",
        [unmatchedPaymentId]
      ),
      /authentication required/i
    );
  });
});
