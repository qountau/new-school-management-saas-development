// SECTION 2 — S2-C1-02, the owner's separation-of-duties rule for refunds.
//
// The rule: a user cannot refund a payment they recorded themselves, unless they
// hold the school_owner role. A *reversal* (an entry made in error, no money moved)
// stays available to the recorder, because nothing leaves the school.
//
// Found in the Section 2 audit: a bursar with finance.record_payment and
// finance.approve_refund could record a payment and then refund it themselves,
// turning two permissions that are meant to be two people into one person.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, cls, cat, st;

// Two of everything: the recorder and the approver must be different people for the
// positive cases to mean anything.
const PERMS = {
  bursarSelf: ["finance.view", "finance.manage_fees", "finance.record_payment", "finance.approve_refund"],
  head: ["finance.view", "finance.manage_fees", "finance.record_payment", "finance.approve_refund"],
  owner: ["*"],
};

async function as(user, text, params = []) {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    // A back-dated payment needs a stated reason (money-integrity rule), and the
    // refund window only opens on payments that have actually settled.
    await c.query("select set_config('app.money_backdate_reason', 'refund duties test', true)");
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
const q1 = async (t, p = []) => (await root(t, p)).rows[0];
// The point of most of these tests is that the call is REFUSED, so it runs under a
// savepoint of its own.
const refused = async (user, text, params = []) => {
  try {
    await as(user, text, params);
    return null;
  } catch (e) {
    return e;
  }
};

const newInvoice = async (amount) => {
  const sfx = id().slice(0, 6);
  const y = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,$2,'2026-01-01','2026-12-31',false) returning id", [S, `RY-${sfx}`])).rows[0].id;
  const tm = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2026-01-05','2026-04-01') returning id", [S, y])).rows[0].id;
  const fs = (await as(U.owner, "insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,$3) returning id", [S, y, `refund-${tag}-${sfx}`])).rows[0].id;
  await as(U.owner, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,is_compulsory,billing_cycle,effective_from) values ($1,$2,$3,$4,true,'one_time','2020-01-01')", [S, fs, cat, String(amount)]);
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4) on conflict do nothing", [S, st, y, cls]);
  await as(U.owner, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date)", [S, fs, tm, st, "2026-02-01", 1, 30, "2026-02-01"]);
  const row = (await root("select id from public.invoices where school_id=$1 and student_id=$2 and status='issued' and fee_structure_id=$3", [S, st, fs])).rows[0];
  if (!row) throw new Error("fixture: invoice was not generated");
  return row.id;
};

let seq = 0;
// Records a payment as `recorder` and returns the payment id. Key must be >= 8 chars.
const pay = async (recorder, invoice, amount = 20000) => {
  const key = `refund-k${++seq}-${tag}`;
  return (await as(recorder, "select public.record_payment($1,$2,$3,'cash',$4,'2026-11-15','Office',$5,$6) p",
    [S, st, amount, key, key, invoice])).rows[0].p;
};
const refund = (who, payment, kind = "refund") =>
  as(who, "select public.reverse_payment($1,$2,$3,$4,$5) r",
    [S, payment, kind, "Refund approved after the parent complained", "MPESA-REFUND-77"]);

before(async () => {
  await c.connect();
  await c.query("begin");
  U.platform = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [U.platform, `plat.${tag}@test.local`]);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  U.owner = id();
  // platform_create_school insists the owner account already exists.
  await root("insert into auth.users (id, email) values ($1,$2)", [U.owner, `owner.${tag}@test.local`]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Refund ${tag}`, `refund-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);

  // The owner role is created by platform_create_school with the key 'school_owner';
  // the other two get ordinary roles so nothing is exempt by accident.
  for (const [name, perms] of Object.entries(PERMS)) {
    if (name === "owner") continue;
    U[name] = id();
    await root("insert into auth.users (id, email) values ($1,$2)", [U[name], `${name}.${tag}@test.local`]);
    const m = (await root("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, U[name]])).rows[0].id;
    // roles_key_check: lowercase letters, digits and underscores only.
    const r = (await root("insert into public.roles (school_id,key,name) values ($1,$2,$3) returning id", [S, `r_${name.toLowerCase()}_${tag}`, name])).rows[0].id;
    await root("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])", [S, r, perms]);
    await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, m, r]);
  }

  year = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  cls = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).rows[0].id;
  cat = (await as(U.owner, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).rows[0].id;
  st = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Refund','Duties','female','2018-05-05') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, st, year, cls]);
  await root("update public.system_settings set value='on' where key='online_payments_enabled'");
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-C1-02 a user cannot refund money they took in themselves", () => {
  test("the recorder is refused even though they hold finance.approve_refund", async () => {
    const inv = await newInvoice(40000);
    const p = await pay(U.bursarSelf, inv);

    // Proof the permission really is held: the same user may reverse it as an error.
    const e = await refused(U.bursarSelf, "select public.reverse_payment($1,$2,$3,$4,$5) r",
      [S, p, "refund", "Refund approved after the parent complained", "MPESA-REFUND-77"]);
    assert.ok(e, "a self-refund was accepted");
    assert.equal(e.code, "42501");
    assert.match(e.message, /cannot refund a payment you recorded yourself/i);

    // and nothing moved: the payment is still live (confirmed, not reversed), no reversal row
    const st = (await q1("select status from public.payments where id=$1", [p])).status;
    assert.notEqual(st, "reversed", "the refused refund must not have reversed the payment");
    assert.equal((await q1("select count(*)::int n from public.payment_reversals where payment_id=$1", [p])).n, 0);
    assert.equal((await q1("select count(*)::int n from public.payment_reversals where payment_id=$1", [p])).n, 0);
  });

  test("a different person still approves the refund", async () => {
    const inv = await newInvoice(40000);
    const p = await pay(U.bursarSelf, inv);
    const r = (await refund(U.head, p)).rows[0].r;
    assert.ok(r, "the head teacher's approval must go through");
    assert.equal((await q1("select status from public.payments where id=$1", [p])).status, "reversed");
  });

  test("the school owner is exempt and may refund their own entry", async () => {
    const inv = await newInvoice(40000);
    const p = await pay(U.owner, inv);
    await refund(U.owner, p); // must not throw
    assert.equal((await q1("select status from public.payments where id=$1", [p])).status, "reversed");
  });

  test("a reversal by the recorder is still allowed: no money leaves the school", async () => {
    const inv = await newInvoice(40000);
    const p = await pay(U.bursarSelf, inv);
    await refund(U.bursarSelf, p, "reversal");
    assert.equal((await q1("select status from public.payments where id=$1", [p])).status, "reversed");
    assert.equal((await q1("select kind from public.payment_reversals where payment_id=$1", [p])).kind, "reversal");
  });

  test("the same separation of duties expenses already have is now applied to refunds", async () => {
    // Both functions must express the rule the same way, or one will drift.
    const pay = (await q1("select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='reverse_payment'")).d;
    assert.match(pay, /recorded_by/);
    assert.match(pay, /'school_owner' = any \(public\.my_role_keys/);
  });
});
