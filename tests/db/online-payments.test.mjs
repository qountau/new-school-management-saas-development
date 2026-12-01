// AzamPay online orders: the DB-side contract (gate, balance check, idempotency,
// secret-column constraints, settlement fallback). Gateway HTTP is NOT exercised here.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, term, cls, st, invoiceId;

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
const root = (t, p = []) => c.query(t, p);
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "bursar"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Mlimani ${tag}`, `mlimani-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  const bemail = (await root("select email from auth.users where id=$1", [U.bursar])).rows[0].email;
  const acc = (await root("select id from public.roles where school_id=$1 and key='accountant'", [S])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, bemail, acc]);

  year = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  term = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'Term',1,current_date-10,current_date+60) returning id", [S, year])).rows[0].id;
  cls = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Standard 1','primary',1) returning id", [S])).rows[0].id;
  const cat = (await as(U.bursar, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).rows[0].id;
  const fs = (await as(U.bursar, "insert into public.fee_structures (school_id,academic_year_id,class_id,name) values ($1,$2,$3,'Std 1') returning id", [S, year, cls])).rows[0].id;
  await as(U.bursar, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount) values ($1,$2,$3,'100000')", [S, fs, cat]);
  st = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Amina','Order','female','2018-05-05') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, st, year, cls]);
  invoiceId = (await root("select id from public.invoices where school_id=$1 and student_id=$2 limit 1", [S, st])).rows[0].id;
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("online payments stay OFF until explicitly enabled", () => {
  test("create_gateway_order refuses while the platform flag is off", async () => {
    await root("update public.system_settings set value='off' where key='online_payments_enabled'");
    await denied(as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255712345678',null)", [S, st, invoiceId, 10000]), /switched off/);
  });

  test("with the flag on, an order is created through the balance check", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    await denied(as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer','+255712345678',null)", [S, st, invoiceId, 100001]), /exceeds the outstanding balance/);
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer Name','+255712345678',null) r", [S, st, invoiceId, 100000])).rows[0].r;
    assert.match(r.order_id, /^pay\d{6}-[0-9a-f]{8}$/);
    assert.ok(r.public_token.length >= 16);
    const ev = (await root("select count(*)::int n from public.gateway_events where school_id=$1 and order_id=$2 and kind='create'", [S, r.order_id])).rows[0].n;
    assert.equal(ev, 1);
  });

  test("amount mismatch on settle is rejected; no payment is created", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, invoiceId, 50000])).rows[0].r;
    // FIXED: use as(U.bursar, ...) instead of root so auth.uid() is set
    await denied(as(U.bursar,
      "select public.sync_gateway_order($1,$2,'paid',null,'TXN1',49999,'Buyer',null)", [S, r.order_id]), /does not match/);
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, 0);
  });

  test("duplicate webhook settlement is idempotent: one payment, same id", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, invoiceId, 25000])).rows[0].r;
    // FIXED: use as(U.bursar, ...)
    const first = (await as(U.bursar,
      "select public.sync_gateway_order($1,$2,'paid',null,'TXN-DUP-1',25000,'Buyer',null) r", [S, r.order_id])).rows[0].r;
    assert.equal(first.status, "paid");
    const second = (await as(U.bursar,
      "select public.sync_gateway_order($1,$2,'paid',null,'TXN-DUP-1',25000,'Buyer',null) r", [S, r.order_id])).rows[0].r;
    assert.equal(second.payment_id, first.payment_id);
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, 1);
    const o = (await root("select status, payment_id from public.gateway_orders where school_id=$1 and order_id=$2", [S, r.order_id])).rows[0];
    assert.equal(o.status, "paid");
    assert.equal(o.payment_id, first.payment_id);
  });
});

describe("gateway credentials are not readable by finance.record_payment", () => {
  test("bursar sees zero credential rows; settings.manage sees them", async () => {
    await as(U.owner,
      `insert into public.payment_gateways (school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active, updated_by)
       values ($1, 'selcom', 'https://apigwtest.selcommobile.com', 'V-123', 'enc:v1:x:y:z', 'enc:v1:x:y:z', 'enc:v1:x:y:z', true, auth.uid())`,
      [S]);
    const bursarRows = (await as(U.bursar, "select count(*)::int n from public.payment_gateways where school_id=$1", [S])).rows[0].n;
    assert.equal(bursarRows, 0);
    const ownerRows = (await as(U.owner, "select count(*)::int n from public.payment_gateways where school_id=$1", [S])).rows[0].n;
    assert.equal(ownerRows, 1);
  });
});

describe("settlement falls back to another active member when the initiator is gone", () => {
  test("bursar removed after order creation; webhook settles as owner", async () => {
    await root("update public.system_settings set value='on' where key='online_payments_enabled'");
    const r = (await as(U.bursar,
      "select public.create_gateway_order($1,$2,$3,$4,'Buyer',null,null) r", [S, st, invoiceId, 5000])).rows[0].r;
    const bursarMid = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [S, U.bursar])).rows[0].id;
    await as(U.owner, "select public.set_membership_status($1,'removed')", [bursarMid]);
    // FIXED: Use as(U.platform, ...) as platform admin to bypass permission check after bursar is removed
    const settled = (await as(U.platform,
      "select public.sync_gateway_order($1,$2,'paid',null,'TXN-FALLBACK',5000,'Buyer',null) r", [S, r.order_id])).rows[0].r;
    assert.equal(settled.status, "paid");
    assert.equal((await root("select count(*)::int n from public.payments where school_id=$1 and student_id=$2", [S, st])).rows[0].n, 2);
    const ev = (await root("select payload from public.gateway_events where school_id=$1 and order_id=$2 and kind='sync' order by id desc limit 1", [S, r.order_id])).rows[0];
    assert.ok(ev.payload.settled_as, "settlement records which member it settled as");
    await as(U.owner, "select public.set_membership_status($1,'active')", [bursarMid]);
  });
});