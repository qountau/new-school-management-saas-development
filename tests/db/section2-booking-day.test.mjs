// S2-070: money is booked on the SCHOOL's calendar day. The database this runs against is
// pinned to Africa/Dar_es_Salaam (tests/db/session-timezone.mjs), so `current_date` and the
// school's day agree -- which is exactly why these tests move the school instead of the clock.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
let S, sp = 0;
const root = async (t, p = []) => {
  const s = `r${++sp}`; await c.query(`savepoint ${s}`);
  try { const r = await c.query(t, p); await c.query(`release savepoint ${s}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${s}`); throw e; }
};
const as = async (u, t, p = []) => {
  const s = `a${++sp}`; await c.query(`savepoint ${s}`); let failed = false;
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [u]);
    const r = await c.query(t, p); await c.query(`release savepoint ${s}`); return r;
  } catch (e) { failed = true; await c.query(`rollback to savepoint ${s}`); throw e; }
  finally { if (!failed) await c.query("reset role"); await c.query("select set_config('request.jwt.claim.sub','',true)"); }
};
const q1 = async (t, p = []) => (await root(t, p)).rows[0];

before(async () => {
  await c.connect();
  await c.query("begin");
  const admin = (await root("insert into auth.users (id,email) values ($1,$2) returning id", [randomUUID(), `t-admin.${tag}@t.local`])).rows[0].id;
  await root("insert into public.platform_admins (user_id) values ($1)", [admin]);
  await as(admin, "select 1");
  S = (await as(admin, "select public.platform_create_school($1,$2,$3,'primary','Dar','Kin','0700','s@t.local','standard',14) s",
    [admin, `Day ${tag}`, `day-${tag}`])).rows[0].s;
  await c.query("reset role"); await c.query("select set_config('request.jwt.claim.sub','',true)");
});
after(async () => { await c.query("rollback"); await c.end(); });

describe("S2-070 money is booked on the school's day", () => {
  test("school_today follows the school's timezone, not the session's", async () => {
    // Kiribati is UTC+14 and Pago Pago UTC-11: these can never be the same calendar day.
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Africa/Dar_es_Salaam"]) {
      await root("update public.school_settings set timezone = $2 where school_id = $1", [S, tz]);
      const expected = (await q1("select (now() at time zone $1)::date::text d", [tz])).d;
      assert.equal((await q1("select public.school_today($1)::text d", [S])).d, expected,
        `school_today must report ${tz}'s date`);
    }
    await root("update public.school_settings set timezone = 'Africa/Dar_es_Salaam' where school_id = $1", [S]);
  });

  test("recording a payment with no date uses the school's day, and never refuses itself", async () => {
    // Kiritimati (UTC+14) and Pago Pago (UTC-11) are 25 hours apart, so their calendar dates can
    // never be the same day. Park the session on one and the school on the other: if the product
    // borrows the session's date, the assertion below cannot accidentally pass.
    await c.query("set local time zone 'Pacific/Kiritimati'");
    await root("update public.school_settings set timezone = 'Pacific/Pago_Pago' where school_id = $1", [S]);
    try {
      const sessionDay = (await q1("select current_date::text d")).d;
      const schoolDay = (await q1("select public.school_today($1)::text d", [S])).d;
      assert.notEqual(sessionDay, schoolDay, "precondition: the two dates must differ");

      const owner = (await root("insert into auth.users (id,email) values ($1,$2) returning id",
        [randomUUID(), `t-owner.${tag}@t.local`])).rows[0].id;
      const rid = (await q1("select id from public.roles where school_id=$1 and key='school_owner'", [S])).id;
      const mid = (await q1("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, owner])).id;
      await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mid, rid]);
      const stu = (await q1("insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'A','B','female','2016-01-01') returning id", [S])).id;
      const yr = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,$2,date_trunc('year',$3::date)::date,(date_trunc('year',$3::date)+interval '1 year - 1 day')::date,true) returning id",
        [S, `y${tag}`, schoolDay])).id;
      const inv = (await q1("insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,issued_on,due_on,billing_period,currency,total_amount,status) values ($1,$2,$3,$4,$5,$5,$5,'TZS',1000,'issued') returning id",
        [S, stu, yr, `INV-${tag}`, schoolDay])).id;

      // no p_received_on: the product must decide, in the school's calendar
      await as(owner, "select public.record_payment($1,$2,$3,'cash','R1',null,'Parent',$4,$5)",
        [S, stu, 1000, `key-${tag}`, inv]);
      const booked = (await q1("select received_on::text d from public.payments where school_id=$1 and idempotency_key=$2", [S, `key-${tag}`])).d;
      assert.equal(booked, schoolDay, "money recorded 'today' must land on the SCHOOL's today, not the session's");
      assert.notEqual(booked, sessionDay, "it must not land on the server/session's date");
    } finally {
      await root("update public.school_settings set timezone = 'Africa/Dar_es_Salaam' where school_id = $1", [S]);
      await c.query("set local time zone 'Africa/Dar_es_Salaam'");
    }
  });

  test("the settlement path no longer trusts the server clock", async () => {
    // Structural, because driving a real gateway token is covered in online-payments.test.mjs:
    // the two expressions that booked money and judged the closed period must be gone.
    const sync = (await q1("select prosrc p from pg_proc where proname='sync_gateway_order'")).p;
    const settle = (await q1("select prosrc p from pg_proc where proname='settle_verified_gateway_order'")).p;
    assert.doesNotMatch(sync, /current_date, p_payer/,
      "sync_gateway_order must not book the gateway payment on the server's date");
    assert.match(sync, /now\(\) at time zone coalesce\(\(select s\.timezone/);
    assert.doesNotMatch(settle, /money_period_is_closed\(v_o\.school_id, current_date\)/,
      "the closed-period decision must use the school's day");
  });
});
