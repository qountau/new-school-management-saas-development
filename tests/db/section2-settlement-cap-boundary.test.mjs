// SECTION 2 — B/E: online payments. S2-050 was recorded as a Medium defect on the
// assumption that `authenticated` could reach sync_gateway_order's allocate cap. That
// assumption was never measured. It is false, and this file records the measurement so
// it is not re-litigated (or "fixed" a second time).
//
// THE CLAIM THAT WAS WRONG
// ------------------------
// sync_gateway_order(uuid,text,text,text,text,numeric,text,text,numeric) DOES take
// p_allocate_cap. It is NOT granted to any application role:
//
//     sync_gateway_order      explicit grantees: postgres      anon=false authenticated=false
//     settle_verified_gateway_order  grantees: postgres, authenticated
//     settle_verified_gateway_order(p_token text)   <- the token is the only input
//
// The settlement chain is: webhook verifies the charge with AzamPay -> issue_settlement
// token -> settle_verified_gateway_order(token), which COMPUTES the absorbable cap
// internally from invoice_balances and passes it inward. A caller cannot choose it. The
// capability removed from record_payment in S2-049 was the only way to express a cap,
// and that was a real defect; this path is not.
//
// These tests are negative on purpose: they assert the door is shut, so that a future
// "helpful" grant of sync_gateway_order to authenticated is caught immediately rather
// than at 02:00 when a parent's AzamPay charge settles for the wrong amount.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S, year, student;

const root = (t, p = []) => c.query(t, p);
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

const newUser = async (n) => {
  const u = randomUUID();
  await root("insert into auth.users (id, email) values ($1,$2)", [u, `${n}.${tag}@test.local`]);
  return u;
};

const SYNC_SIG = "public.sync_gateway_order(uuid,text,text,text,text,numeric,text,text,numeric)";

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Sync ${tag}`, `sync-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency = 'TZS' where school_id = $1", [S]);
  // The platform-level switch: settlement refuses with 55000 while online payments are off.
  await root("update public.system_settings set value='on' where key='online_payments_enabled'");
  year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
  student = (await q1(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
     values ($1,'Sync','Pupil','female','2018-01-01') returning id`, [S])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-050 the settlement core is not reachable by an application role", () => {
  test("neither authenticated nor anon can execute sync_gateway_order", async () => {
    const r = await q1(
      `select has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') a,
              has_function_privilege('anon',          $1::regprocedure, 'EXECUTE') b`, [SYNC_SIG]);
    assert.deepEqual([r.a, r.b], [false, false],
      "a grant here would put a caller-chosen allocation cap back on the public surface");
  });

  test("a school owner attempting the capped settlement call is refused with 42501", async () => {
    // The exact shape of the S2-049 attack, aimed at the other entry point.
    const r = await as(U.owner,
      "select public.sync_gateway_order($1,$2,'paid',null,'TXN',1000,'B',null,1)",
      [S, `order-${tag}`]).then(() => null, (e) => e);
    assert.ok(r, "the call must fail");
    assert.equal(r.code, "42501", "refused for want of privilege");
    assert.match(r.message, /permission denied for function sync_gateway_order/);
  });

  test("the settlement token path takes only a token, so no cap can be supplied", async () => {
    const args = await q1(
      `select pg_get_function_identity_arguments(p.oid) a from pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.proname = 'settle_verified_gateway_order'`);
    assert.equal(args.a, "p_token text",
      "if this ever grows a cap parameter, the cap is caller-chosen again and S2-050 is real");
  });

  test("authenticated is granted the token path and nothing broader", async () => {
    const r = await q1(
      `select has_function_privilege('authenticated','public.settle_verified_gateway_order(text)','EXECUTE') t`);
    assert.equal(r.t, true, "the verified settlement entry point must remain usable");
  });
});

describe("S2-050 AzamPay partial payment still settles correctly (positive control)", () => {
  test("a charge larger than the balance absorbs only the balance and parks the rest", async () => {
    // invoice 100000, a 40000 waiver reduces it to 60000, the parent is charged 100000.
    const inv = (await q1(
      `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                    currency,total_amount,issued_on,due_on,status)
       values ($1,$2,$3,$4,'TZS',100000,current_date,current_date + 30,'issued') returning id`,
      [S, student, year, `SYNC-${randomUUID().slice(0, 8)}`])).id;

    const order = (await as(U.owner,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255700000000','b@t.local') r",
      [S, student, inv, 100000])).rows[0].r;

    await as(U.owner, "select public.adjust_invoice($1,$2,'waiver','decrease',40000,'hardship waiver')", [S, inv]);

    const token = (await root(
      "select public.issue_settlement_token($1,$2,$3,'TZS',$4,'REF','school_fee') t",
      [S, order.order_id, 100000, `TX-${randomUUID().slice(0, 10)}`])).rows[0].t;

    const settled = (await as(U.owner, "select public.settle_verified_gateway_order($1) r", [token])).rows[0].r;
    assert.equal(settled.status, "paid", "the charge settles through the verified path");

    const payment = (await q1(
      `select p.id, p.amount::text a from public.payments p
        where p.school_id=$1 and p.status='confirmed'
          and exists (select 1 from public.payment_allocations a where a.payment_id=p.id and a.invoice_id=$2)`,
      [S, inv]));
    assert.equal(payment.a, "100000.00", "the payment records the FULL provider-confirmed amount");

    const allocated = (await q1(
      `select coalesce(sum(pa.amount),0)::text s from public.payment_allocations pa
        where pa.payment_id=$1 and pa.invoice_id=$2`, [payment.id, inv])).s;
    assert.equal(Number(allocated), 60000, "only the absorbable part is credited");

    const parked = (await q1(
      "select amount::text a, status from public.unmatched_payments where school_id=$1 and invoice_id=$2", [S, inv]));
    assert.equal(parked.a, "40000.00", "the remainder is parked for review, not lost");
    assert.equal(parked.status, "pending_review");
  });
});
