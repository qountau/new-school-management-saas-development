// S2-035 — one platform bank transfer must not be creditable twice.
//
// record_platform_payment() was idempotent only on the caller-supplied
// idempotency key. The bank's own reference had no uniqueness protection, so a
// re-keyed retry (timeout resubmission, double-click, two staff reconciling the
// same statement) credited one movement of money twice: two payments, two
// receipts, two subscription periods extended.
//
// The protection mirrors public.payments' existing payments_unique_reference
// contract: unique per (school, method, lower(reference)), NOT applied to cash or
// to unreferenced payments. Those are the positive paths this file must keep
// green -- the fix must not turn "two legitimate cash payments of the same
// amount" into a duplicate error.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S;

async function root(text, params = []) {
  return c.query(text, params);
}

async function as(user, text, params = []) {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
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

async function newUser(name) {
  const u = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [u, `${name}-${tag}-${u.slice(0, 6)}@example.invalid`]);
  await root("insert into public.profiles (id, full_name) values ($1,$2) on conflict (id) do nothing", [u, name]);
  return u;
}

/**
 * Issue a payable platform invoice for the school and return its id + total.
 * create_platform_invoice() is deliberately idempotent per period, so each call
 * takes a distinct future period -- otherwise the second call would hand back the
 * first (already paid) invoice and the test would be measuring the wrong thing.
 */
let periodOffset = 60;
async function freshPlatformInvoice() {
  const start = periodOffset;
  periodOffset += 30;
  const inv = (await as(U.platform,
    `select public.create_platform_invoice($1,'standard','monthly',current_date + $2::int, current_date + $3::int,false,false,null) i`,
    [S, start, start + 29])).rows[0].i;
  const { total_amount, currency } = (await root(
    "select total_amount::text, currency from public.platform_subscription_invoices where id=$1", [inv],
  )).rows[0];
  return { inv, amount: total_amount, currency };
}

const record = (inv, amount, reference, key, method = "bank_transfer") =>
  as(U.platform,
    `select public.record_platform_payment($1,$2,$3,$4,$5,$6,'Payer Name') id`,
    [S, inv, amount, method, reference, key]);

before(async () => {
  await c.connect();
  await c.query("begin");
  await c.query("update public.system_settings set value='off' where key='self_service_school_registration'");
  for (const n of ["platform", "owner", "plain"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,'primary',null,null,null,null,'standard',30) s",
    [U.owner, `RefUniq ${tag}`, `refuniq-${tag}`])).rows[0].s;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-035 a platform provider reference is unique per school and method", () => {
  test("one transfer reference cannot be credited against two invoices under different keys", async () => {
    const one = await freshPlatformInvoice();
    const two = await freshPlatformInvoice();
    const reference = `BANKREF-${tag.toUpperCase()}-A`;

    const first = (await record(one.inv, one.amount, reference, `key-a-1-${tag}`)).rows[0].id;
    assert.ok(first);

    // The same movement of money, submitted again under a new idempotency key.
    // Before the fix this succeeded: two credits for one bank transfer.
    await assert.rejects(
      record(two.inv, two.amount, reference, `key-a-2-${tag}`),
      (e) => {
        assert.equal(e.code, "23505", `expected a uniqueness violation, got ${e.code}: ${e.message}`);
        assert.match(e.message, /platform_subscription_payments_unique_reference/);
        return true;
      },
    );

    const paid = (await root(
      "select count(*)::int n from public.platform_subscription_payments where school_id=$1 and lower(provider_reference)=lower($2)",
      [S, reference],
    )).rows[0].n;
    assert.equal(paid, 1, "exactly one payment may carry this reference");
  });

  test("the duplicate is refused even when the reference differs only by case", async () => {
    const one = await freshPlatformInvoice();
    const two = await freshPlatformInvoice();
    // Banks and operators are inconsistent about case; the school-level
    // contract normalises with lower(), so this one must too.
    await record(one.inv, one.amount, `MixCase-${tag}-B`, `key-b-1-${tag}`);
    await assert.rejects(
      record(two.inv, two.amount, `mIxCaSe-${tag}-b`, `key-b-2-${tag}`),
      (e) => e.code === "23505",
    );
  });

  test("a legitimate re-submission with the SAME idempotency key stays idempotent", async () => {
    const one = await freshPlatformInvoice();
    const key = `key-c-1-${tag}`;
    const a = (await record(one.inv, one.amount, `REF-${tag}-C`, key)).rows[0].id;
    // A retry of the identical request must return the original payment, not fail.
    const b = (await record(one.inv, one.amount, `REF-${tag}-C`, key)).rows[0].id;
    assert.equal(b, a, "the same idempotency key must yield the same payment");
    assert.equal((await root(
      "select count(*)::int n from public.platform_subscription_payments where school_id=$1 and lower(provider_reference)=lower($2)",
      [S, `REF-${tag}-C`],
    )).rows[0].n, 1);
  });

  test("two genuine payments with different references both succeed", async () => {
    const one = await freshPlatformInvoice();
    await record(one.inv, one.amount, `REF-${tag}-D1`, `key-d-1-${tag}`);
    const two = await freshPlatformInvoice();
    const p2 = (await record(two.inv, two.amount, `REF-${tag}-D2`, `key-d-2-${tag}`)).rows[0].id;
    assert.ok(p2, "a distinct reference is a distinct payment");
  });

  test("an unreferenced manual payment is still allowed (cash has no provider reference)", async () => {
    // Documented design decision: cash legitimately carries no provider
    // reference, and two genuine cash payments must not be collapsed.
    const one = await freshPlatformInvoice();
    const a = (await record(one.inv, one.amount, null, `key-e-1-${tag}`, "manual")).rows[0].id;
    assert.ok(a);
    const two = await freshPlatformInvoice();
    const b = (await record(two.inv, two.amount, null, `key-e-2-${tag}`, "manual")).rows[0].id;
    assert.ok(b, "unreferenced manual payments must remain permitted");
  });

  test("the same reference at a different school is not blocked", async () => {
    // Uniqueness is per school, exactly like payments_unique_reference. Two
    // schools quoting the same bank statement line is not an error.
    const other = (await as(U.platform,
      "select public.platform_create_school($1,$2,$3,'primary',null,null,null,null,'standard',30) s",
      [U.plain, `RefUniq2 ${tag}`, `refuniq2-${tag}`])).rows[0].s;
    const inv = (await as(U.platform,
      "select public.create_platform_invoice($1,'standard','monthly',current_date,current_date+29,false,false,null) i",
      [other])).rows[0].i;
    const { total_amount } = (await root(
      "select total_amount::text from public.platform_subscription_invoices where id=$1", [inv],
    )).rows[0];
    const reference = `SHARED-${tag}-F`;
    const mine = await freshPlatformInvoice();
    await as(U.platform, "select public.record_platform_payment($1,$2,$3,'bank_transfer',$4,$5,'P') id",
      [S, mine.inv, mine.amount, reference, `key-f-1-${tag}`]);
    const theirs = (await as(U.platform, "select public.record_platform_payment($1,$2,$3,'bank_transfer',$4,$5,'P') id",
      [other, inv, total_amount, reference, `key-f-2-${tag}`])).rows[0].id;
    assert.ok(theirs, "the same reference at another school must be accepted");
  });
});
