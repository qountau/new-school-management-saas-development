/**
 * Section 5, cycle 4 — two cross-cutting properties, and no new defect.
 *
 * Cycle 4 went after classes with a platform-wide blast radius that earlier cycles had not
 * touched: idempotency keys (one tenant's accounting entries idempotent against another's), the
 * audit trail as a *tamper* surface rather than a read surface, and the authenticated routes that
 * had no test at all.
 *
 * This file pins the two properties that turned out to be true but only by arrangement.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.DATABASE_URL;
const skip = url ? false : "no DATABASE_URL — run with the database harness";

let c;
const tag = randomUUID().slice(0, 8);
const U = {};
let A;
let B;
let studentA;
let studentB;

const root = (sql, params = []) => c.query(sql, params);

async function as(user, sql, params = []) {
  await c.query("savepoint probe");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint probe");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint probe");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

/** An issued invoice for the whole amount, so a recorded payment has something to allocate to. */
async function invoice(school, student, total, number) {
  const year = randomUUID();
  await root(`insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
              values ($1, $2, date_trunc('year', current_date)::date,
                      (date_trunc('year', current_date) + interval '1 year - 1 day')::date, true)`,
    [school, `y-${year.slice(0, 8)}`]).catch(() => undefined);
  const yearId = (await root("select id from public.academic_years where school_id = $1 and is_current limit 1", [school])).rows[0].id;
  return (await root(`insert into public.invoices
      (school_id, student_id, academic_year_id, invoice_number, issued_on, due_on, billing_period, currency, total_amount, status)
      values ($1,$2,$3,$4,current_date,current_date,current_date,'TZS',$5,'issued') returning id`,
    [school, student, yearId, number, total])).rows[0].id;
}

const newUser = async (n) => {
  const id = randomUUID();
  await root("insert into auth.users (id, email) values ($1, $2)", [id, `${n}.${tag}@idem.test.local`]);
  return id;
};

before(async () => {
  if (!url) return;
  c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await c.connect();
  await c.query("begin");
  await c.query("set local statement_timeout = '30s'");
  for (const n of ["platform", "ownerA", "ownerB"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Dodoma',null,null,null,'trial',30) s",
    [U.ownerA, `Idem A ${tag}`, `idem-a-${tag}`])).rows[0].s;
  B = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Arusha',null,null,null,'trial',30) s",
    [U.ownerB, `Idem B ${tag}`, `idem-b-${tag}`])).rows[0].s;
  studentA = (await as(U.ownerA,
    "insert into public.students (school_id, first_name, last_name, gender, date_of_birth) values ($1,'Neema','Idem','female','2019-02-02') returning id",
    [A])).rows[0].id;
  // record_payment allocates against an invoice, so the fixture needs one per school: a payment
  // that exceeds the outstanding balance is refused (measured: "Payment exceeds the outstanding
  // balance by 100.00"), which is the fee engine working, not the idempotency path.
  studentB = (await as(U.ownerB,
    "insert into public.students (school_id, first_name, last_name, gender, date_of_birth) values ($1,'Baraka','Idem','male','2019-03-03') returning id",
    [B])).rows[0].id;
  await invoice(A, studentA, 10_000, `INV-A-${tag}`);
  await invoice(B, studentB, 10_000, `INV-B-${tag}`);
});

after(async () => {
  if (!c) return;
  await c.query("rollback").catch(() => undefined);
  await c.end().catch(() => undefined);
});

// A cash reference must be unique (measured: "That cash reference has already been used for
// another payment"), so each call carries its own reference derived from the key under test.
const RECORD = "select public.record_payment($1,$2,$3,'cash',$4,current_date,null,$5,null) r";

test("an idempotency key is scoped to its own school", { skip }, async () => {
  const key = `shared-${tag}`;
  // Two schools receive a payment carrying the SAME idempotency key — the shape a client that
  // reuses a UUID would produce, and the shape an attacker would try on purpose.
  const first = (await as(U.ownerA, RECORD, [A, studentA, 100, `ref-a-${key}`, key])).rows[0].r;
  const second = (await as(U.ownerB, RECORD, [B, studentB, 250, `ref-b-${key}`, key])).rows[0].r;
  assert.ok(first && second, "one of the two payments was not recorded");
  assert.notEqual(first, second, "one school's payment was returned for another school's request");
  // Assert the thing that matters, rather than the shape of the call:
  const rows = (await root(
    "select school_id, amount::text from public.payments where id = any($1::uuid[]) order by amount",
    [[first, second]])).rows;
  assert.equal(rows.length, 2, "the duplicate was silently swallowed instead of being recorded per school");
});

test("a repeated key inside ONE school returns the original payment, not a second one", { skip }, async () => {
  const key = `repeat-${tag}`;
  const first = (await as(U.ownerA, RECORD, [A, studentA, 75, `ref1-${key}`, key])).rows[0].r;
  const again = (await as(U.ownerA, RECORD, [A, studentA, 75, `ref1-${key}`, key])).rows[0].r;
  assert.equal(again, first, "the same key in the same school created a different payment");
  const n = (await root("select count(*)::int n from public.payments where school_id = $1 and idempotency_key = $2",
    [A, key])).rows[0].n;
  assert.equal(n, 1, "the same key in the same school was written twice");
});

test("a key replayed with a different amount is refused, not quietly ignored", { skip }, async () => {
  // The dangerous silent failure: a caller retries with a corrected amount and is told "ok" while
  // the original amount stands. The function must raise.
  const key = `mismatch-${tag}`;
  await as(U.ownerA, RECORD, [A, studentA, 500, `ref2-${key}`, key]);
  await assert.rejects(
    as(U.ownerA, RECORD, [A, studentA, 900, `ref3-${key}`, key]),
    (e) => /idempotency/i.test(e.message) || e.code === "23505" || e.code === "P0001",
    "a reused idempotency key with a different amount was accepted",
  );
});

test("the audit trail is write-once for every role that can write it", { skip }, async () => {
  // audit_logs, gateway_events and platform_checkout_events carry a BEFORE UPDATE OR DELETE
  // trigger. financial_period_events and platform_audit_logs do NOT — measured — and are held
  // shut only by the fact that no application role has UPDATE/DELETE on them. That arrangement is
  // the thing worth pinning: if a future migration grants a worker role write access to either
  // table for a good reason, the trail loses its protection silently.
  const unguarded = ["financial_period_events", "platform_audit_logs"];
  for (const table of unguarded) {
    const trigger = (await root(
      "select count(*)::int n from pg_trigger where tgrelid = ('public.' || $1)::regclass and not tgisinternal",
      [table])).rows[0].n;
    if (trigger === 0) {
      // No trigger: then PRIVILEGE is the only protection, so assert the privilege is intact.
      for (const role of ["authenticated", "maintenance_service", "sms_service", "settlement_service"]) {
        const dml = (await root(`select
            has_table_privilege($1, 'public.${table}', 'UPDATE') u,
            has_table_privilege($1, 'public.${table}', 'DELETE') d`, [role])).rows[0];
        assert.deepEqual(dml, { u: false, d: false },
          `${role} can modify ${table}, which has no append-only trigger — the audit trail is editable`);
      }
    }
  }
});

test("audit_logs refuses UPDATE and DELETE even from the owning role", { skip }, async () => {
  // The trigger is the protection that survives a grant, so prove the trigger fires.
  await root(`insert into public.audit_logs (school_id, action, entity_type, metadata)
              values ($1, 'probe.write_once', 'test', '{}'::jsonb)`, [A]);
  for (const [op, sql] of [
    ["UPDATE", "update public.audit_logs set action = 'rewritten' where action = 'probe.write_once'"],
    ["DELETE", "delete from public.audit_logs where action = 'probe.write_once'"],
  ]) {
    await c.query("savepoint w");
    try {
      await assert.rejects(c.query(sql), (e) => e.code === "42501" && /append-only/i.test(e.message),
        `${op} on audit_logs was allowed`);
    } finally {
      await c.query("rollback to savepoint w");
    }
  }
  const still = (await root("select count(*)::int n from public.audit_logs where action = 'probe.write_once'")).rows[0].n;
  assert.equal(still, 1, "the audit row did not survive the attempts to rewrite it");
});
