// SECTION 2 — B/E: money integrity. A caller must not be able to record a payment
// and credit none of it (S2-049).
//
// THE DEFECT
// ----------
// S2-015 added `p_allocate_cap` to record_payment() so a verified gateway charge
// larger than the invoice could be credited partially, with the remainder parked in
// unmatched_payments. As a tenth argument with a DEFAULT it stayed on the public
// surface: `authenticated` holds EXECUTE, and omitting the argument (which is what
// the app does) and supplying it were the same function.
//
// Measured as the school's own owner, invoice 100000 TZS:
//
//     record_payment(amount=1000, p_allocate_cap=0)
//       payment recorded : 1000.00 confirmed
//       allocations      : []
//       unmatched rows   : 0
//       invoice balance  : 100000.00 (unchanged)
//
// 1000 TZS received, nothing credited, nothing explaining the gap. The "no money is
// created or lost" promise lived in a comment: that body never references
// unmatched_payments at all. cap=-5 was accepted identically, unvalidated.
//
// THE FIX
// -------
// The cap is removed from the caller-reachable surface. The body is kept byte-for-byte
// as public._record_payment_capped, reachable only from sync_gateway_order — the one
// path that has verified a provider charge against an order AND already parked the
// remainder before calling in. A guard was impossible (all these functions are
// SECURITY DEFINER owned by postgres, so current_user is postgres on both paths), and
// auto-parking inside the primitive would double count the settlement's own row.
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

async function attempt(fn) {
  await c.query("savepoint a");
  try {
    const r = await fn();
    await c.query("release savepoint a");
    return { ok: true, r };
  } catch (e) {
    await c.query("rollback to savepoint a");
    return { ok: false, e };
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Cap ${tag}`, `cap-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency = 'TZS' where school_id = $1", [S]);
  year = (await q1(
    `insert into public.academic_years (school_id,name,starts_on,ends_on,is_current)
     values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [S])).id;
  student = (await q1(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth)
     values ($1,'Cap','Pupil','female','2018-01-01') returning id`, [S])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

const freshInvoice = async (amount = 100000) => (await q1(
  `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,
                                currency,total_amount,issued_on,due_on,status)
   values ($1,$2,$3,$4,'TZS',$5,current_date,current_date + 30,'issued') returning id`,
  [S, student, year, `CAP-${randomUUID().slice(0, 8)}`, amount])).id;

describe("S2-049 the allocation cap is not reachable by a web caller", () => {
  test("the ten-argument record_payment no longer exists", async () => {
    // Not merely unprivileged: if the overload survived, a caller passing a tenth
    // argument would still reach it. `authenticated` must get 42883.
    const sig = await q1(
      `select to_regprocedure('public.record_payment(uuid,uuid,numeric,text,text,date,text,text,uuid,numeric)') r`);
    assert.equal(sig.r, null, "the cap-capable public overload must be gone");
  });

  test("a caller cannot reach the cap-capable body directly", async () => {
    const r = await attempt(() => as(U.owner,
      "select public._record_payment_capped($1,$2,1000,'cash',null,current_date,'P','k',null,0)",
      [S, student]));
    assert.equal(r.ok, false, "the internal body must not be executable by a school user");
    assert.equal(r.e.code, "42501", "refused for want of privilege, not for want of a function");
  });

  test("the real defect is gone: a payment can no longer credit nothing", async () => {
    // Before the fix this recorded 1000 as `confirmed` with zero allocations and zero
    // unmatched rows. Now the tenth argument does not parse, so the attempt fails
    // rather than silently destroying the credit.
    const inv = await freshInvoice();
    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,1000,'cash',null,current_date,'Payer',$3,$4,0) p",
      [S, student, `ik-cap0-${tag}`, inv]));
    assert.equal(r.ok, false, "the capped call must not succeed");
    assert.equal(r.e.code, "42883", "no such function: the caller cannot select the cap");

    const credited = await q1(
      `select coalesce(sum(a.amount),0)::text s from public.payment_allocations a
        where a.school_id=$1 and a.invoice_id=$2`, [S, inv]);
    assert.equal(Number(credited.s), 0, "and nothing was credited in the attempt");
    const anyPayment = await q1(
      `select count(*)::int n from public.payments where school_id=$1 and idempotency_key=$2`,
      [S, `ik-cap0-${tag}`]);
    assert.equal(anyPayment.n, 0, "no orphan payment row was left behind either");
  });

  test("a negative or zero cap is no longer an accepted argument at all", async () => {
    for (const cap of [0, -5, 1]) {
      const r = await attempt(() => as(U.owner,
        "select public.record_payment($1,$2,1000,'cash',null,current_date,'P',$3,null,$4) p",
        [S, student, `ik-neg-${cap}-${tag}`, cap]));
      assert.equal(r.ok, false, `cap=${cap} must be unreachable`);
      assert.equal(r.e.code, "42883", `cap=${cap}: no such function`);
    }
  });
});

describe("S2-049 protected behaviour still works", () => {
  test("the ordinary nine-argument call still allocates the full amount", async () => {
    const inv = await freshInvoice();
    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,1000,'cash',null,current_date,'Payer',$3,$4) p",
      [S, student, `ik-ok-${tag}`, inv]));
    assert.equal(r.ok, true, "a school must still be able to record a payment");
    const credited = await q1(
      `select coalesce(sum(a.amount),0)::text s from public.payment_allocations a
        where a.school_id=$1 and a.invoice_id=$2`, [S, inv]);
    assert.equal(credited.s, "1000.00", "the whole payment is credited");
  });

  test("an over-payment is still refused with the same message", async () => {
    const inv = await freshInvoice(500);
    const r = await attempt(() => as(U.owner,
      "select public.record_payment($1,$2,900,'cash',null,current_date,'P',$3,$4) p",
      [S, student, `ik-over-${tag}`, inv]));
    assert.equal(r.ok, false, "an over-payment must still be refused");
    assert.match(r.e.message, /exceeds the outstanding balance/,
      "S2-001/S2-044 wording is unchanged");
  });

  test("no payment in public is PUBLIC-executable", async () => {
    // 000045's invariant, re-asserted for the two functions this change touched.
    const bad = (await root(
      `select p.oid::regprocedure::text t from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname in ('record_payment','_record_payment_capped')
          and exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)`)).rows;
    assert.deepEqual(bad.map((r) => r.t), [], "nothing is granted to PUBLIC");
  });

  test("the cap-capable body is reached only by the settlement path", async () => {
    const callers = (await root(
      `select p.proname from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.prosrc like '%_record_payment_capped%'
          -- record_payment is the public delegate: it forwards to the body with a null
          -- cap, which is the whole point. The cap-carrying caller must be unique.
          and p.proname not in ('_record_payment_capped', 'record_payment') order by 1`)).rows.map((r) => r.proname);
    assert.deepEqual(callers, ["sync_gateway_order"],
      "one caller, the one that parks the remainder itself");
  });
});
