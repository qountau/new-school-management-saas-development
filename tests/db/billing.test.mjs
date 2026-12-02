// Platform-owned onboarding, subscription state, automatic invoicing, payment reference rules, verification.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, term, cls1, cls2, st1, st2;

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
const invCount = async (student) =>
  (await root("select count(*)::int n from public.invoices where school_id=$1 and student_id=$2 and status='issued'", [S, student])).rows[0].n;

before(async () => {
  await c.connect();
  await c.query("begin");
  await c.query("update public.system_settings set value='off' where key='self_service_school_registration'");
  for (const n of ["platform", "owner", "bursar", "head", "plain"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("platform-owned onboarding", () => {
  test("self-service school registration is closed by default", async () => {
    await denied(as(U.owner, "select public.register_school('Nope School',$1,'primary')", [`nope-${tag}`]), /created by the ShuleDesk team/);
  });
  test("only a platform admin can create a school with its owner", async () => {
    const args = [U.owner, `Zawadi ${tag}`, `zawadi-${tag}`, "primary", "Dodoma", null, null, null, "trial", 30];
    await denied(as(U.plain, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", args), /Platform administrator/);
    S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s", args)).rows[0].s;
    const own = await root(
      `select r.key from public.school_memberships m join public.membership_roles mr on mr.membership_id=m.id
       join public.roles r on r.id=mr.role_id where m.school_id=$1 and m.user_id=$2`, [S, U.owner]);
    assert.deepEqual(own.rows.map((x) => x.key), ["school_owner"]);
    const sub = (await root("select plan_key, status, trial_ends_at::text t, renews_on::text r from public.school_subscriptions where school_id=$1", [S])).rows[0];
    assert.equal(sub.plan_key, "trial");
    assert.equal(sub.t, sub.r);
    await denied(as(U.platform, "select public.platform_create_school($1,$2,$3,$4)", [U.owner, "Other", `zawadi-${tag}`, "primary"]), /already taken/);
    await denied(as(U.platform, "select public.platform_create_school($1,$2,$3,$4)", [id(), "Other", `other-${tag}`, "primary"]), /does not exist/);
  });
  test("the new owner can operate the school; an unrelated user cannot see it", async () => {
    assert.equal((await as(U.owner, "select count(*)::int n from public.schools where id=$1", [S])).rows[0].n, 1);
    assert.equal((await as(U.plain, "select count(*)::int n from public.schools where id=$1", [S])).rows[0].n, 0);
    assert.equal((await as(U.owner, "select public.school_access_state($1) s", [S])).rows[0].s.state, "trial");
    await denied(as(U.plain, "select public.school_access_state($1)", [S]), /Permission denied/);
  });
  test("access state: grace, past_due and expired trial", async () => {
    const st = async () => (await as(U.owner, "select public.school_access_state($1) s", [S])).rows[0].s.state;
    await root("update public.school_subscriptions set plan_key='standard', renews_on=current_date-3 where school_id=$1", [S]);
    assert.equal(await st(), "grace");
    await root("update public.school_subscriptions set renews_on=current_date-20 where school_id=$1", [S]);
    assert.equal(await st(), "past_due");
    await root("update public.school_subscriptions set plan_key='trial', renews_on=current_date-1 where school_id=$1", [S]);
    assert.equal(await st(), "expired");
    await root("update public.school_subscriptions set plan_key='standard', renews_on=current_date+20 where school_id=$1", [S]);
    assert.equal(await st(), "active");
  });
});

describe("automatic invoicing by class", () => {
  before(async () => {
    const role = async (user, key) => {
      const email = (await root("select email from auth.users where id=$1", [user])).rows[0].email;
      const rid = (await root("select id from public.roles where school_id=$1 and key=$2", [S, key])).rows[0].id;
      await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, email, rid]);
    };
    await role(U.bursar, "accountant");
    await role(U.head, "headmaster");
    year = (await as(U.owner, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
    term = (await as(U.owner, "insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'Term',1,current_date-10,current_date+60) returning id", [S, year])).rows[0].id;
    cls1 = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Standard 1','primary',1) returning id", [S])).rows[0].id;
    cls2 = (await as(U.owner, "insert into public.classes (school_id,name,level_group,level_order) values ($1,'Standard 2','primary',2) returning id", [S])).rows[0].id;
    const cat = (await as(U.bursar, "insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).rows[0].id;
    for (const [cl, amt, nm] of [[cls1, "300000", "Std 1"], [cls2, "450000", "Std 2"]]) {
      const fs = (await as(U.bursar, "insert into public.fee_structures (school_id,academic_year_id,class_id,name) values ($1,$2,$3,$4) returning id", [S, year, cl, nm])).rows[0].id;
      await as(U.bursar, "insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount) values ($1,$2,$3,$4)", [S, fs, cat, amt]);
    }
  });
  const admit = async (cl, name) => {
    const sid = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,$2,'Test','female','2018-05-05') returning id", [S, name])).rows[0].id;
    await as(U.owner, "insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, sid, year, cl]);
    return sid;
  };
  test("enrolling a student bills the fee structure of THEIR class immediately", async () => {
    st1 = await admit(cls1, "Amina");
    st2 = await admit(cls2, "Baraka");
    const t = async (s) => (await root("select total_amount::text a from public.invoices where school_id=$1 and student_id=$2", [S, s])).rows;
    assert.deepEqual((await t(st1)).map((r) => r.a), ["300000.00"]);
    assert.deepEqual((await t(st2)).map((r) => r.a), ["450000.00"]);
  });
  test("term generation and the daily job are idempotent", async () => {
    assert.equal((await as(U.bursar, "select public.generate_term_invoices($1,$2) n", [S, term])).rows[0].n, 0);
    const r = (await root("select public.run_auto_invoicing() r")).rows[0].r;
    assert.equal(r.failed, 0);
    assert.equal(await invCount(st1), 1);
    await denied(as(U.plain, "select public.generate_term_invoices($1,$2)", [S, term]), /Permission denied/);
  });
  test("turning auto_invoicing off stops billing on enrolment; the manual term button still works", async () => {
    await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);
    const s3 = await admit(cls1, "Chausiku");
    assert.equal(await invCount(s3), 0);
    assert.equal((await as(U.bursar, "select public.generate_term_invoices($1,$2) n", [S, term])).rows[0].n, 1);
    assert.equal(await invCount(s3), 1);
  });
});

describe("payment references and verification", () => {
  const pay = (user, method, ref, amount, key) =>
    as(user, "select public.record_payment($1,$2,$3,$4,$5,null,'Parent',$6) p", [S, st1, amount, method, ref, key]);
  test("bank / mobile-money / cheque payments need a real reference", async () => {
    await denied(pay(U.bursar, "mobile_money", null, "1000", `k-${tag}-1`), /reference is required/);
    await denied(pay(U.bursar, "mobile_money", "ab", "1000", `k-${tag}-2`), /transaction ID/);
    await denied(pay(U.bursar, "mobile_money", "00000000", "1000", `k-${tag}-3`), /placeholder/);
    await denied(pay(U.bursar, "mobile_money", "12345678AB", "1000", `k-${tag}-4`), /placeholder/);
    await denied(pay(U.bursar, "bank_transfer", "FAKE-SLIP-99", "1000", `k-${tag}-5`), /placeholder/);
    await denied(pay(U.bursar, "bank_transfer", "123", "1000", `k-${tag}-6`), /bank slip/);
    await denied(pay(U.bursar, "cheque", "12", "1000", `k-${tag}-7`), /cheque number/);
  });
  test("a valid reference is stored normalised and can be used only once", async () => {
    const p = (await pay(U.bursar, "mobile_money", " sgh1 a2b3c4 ", "50000", `k-${tag}-8`)).rows[0].p;
    assert.equal((await root("select reference from public.payments where id=$1", [p])).rows[0].reference, "SGH1A2B3C4");
    await denied(pay(U.bursar, "mobile_money", "sgh1a2b3c4", "1000", `k-${tag}-9`), /already been used/);
    assert.equal((await root("select count(*)::int n from public.receipts where payment_id=$1", [p])).rows[0].n, 1);
  });
  test("verification needs a second person (owner excepted) and is audited", async () => {
    const p = (await pay(U.bursar, "bank_transfer", "FT26001ABCD", "20000", `k-${tag}-10`)).rows[0].p;
    await denied(as(U.bursar, "select public.verify_payment($1,$2,'ok')", [S, p]), /Permission denied|different person/);
    await as(U.head, "select public.verify_payment($1,$2,'Matches statement')", [S, p]);
    await denied(as(U.head, "select public.verify_payment($1,$2)", [S, p]), /already verified/);
    assert.equal((await root("select count(*)::int n from public.audit_logs where action='finance.payment_verified' and entity_id=$1", [p])).rows[0].n, 1);
    assert.equal((await as(U.head, "select count(*)::int n from public.payment_verifications where school_id=$1", [S])).rows[0].n, 1);
  });
  test("cash may omit a reference but a malformed receipt-book number is refused", async () => {
    await pay(U.bursar, "cash", null, "1000", `k-${tag}-11`);
    await denied(pay(U.bursar, "cash", "bad ref!!", "1000", `k-${tag}-12`), /receipt-book/);
  });
});

describe("platform plan billing and invoicing settings", () => {
  test("recording a plan payment extends the subscription and needs a real reference", async () => {
    await root("update public.school_subscriptions set plan_key='standard', status='past_due', renews_on=current_date-40 where school_id=$1", [S]);
    await denied(as(U.owner, "select public.platform_record_plan_payment($1,1,25000,'mobile_money','SGH1A2B3C9')", [S]), /Platform administrator/);
    await denied(as(U.platform, "select public.platform_record_plan_payment($1,1,25000,'mobile_money','1111')", [S]), /transaction ID/);
    const to = (await as(U.platform, "select public.platform_record_plan_payment($1,2,50000,'mobile_money','SGH1A2B3C9') d", [S])).rows[0].d;
    const sub = (await root("select status, renews_on, (renews_on = (current_date + interval '2 months')::date) ok from public.school_subscriptions where school_id=$1", [S])).rows[0];
    assert.equal(sub.status, "active");
    assert.ok(sub.ok && to);
    await denied(as(U.platform, "select public.platform_record_plan_payment($1,1,25000,'mobile_money','sgh1a2b3c9')", [S]), /already been recorded/);
    const d = (await as(U.platform, "select public.platform_school_detail($1) d", [S])).rows[0].d;
    assert.equal(d.plan_payments.length, 1);
    assert.ok(Number((await as(U.platform, "select public.platform_overview() o")).rows[0].o.collected_30d) >= 50000);
  });
  test("a school on the trial plan must be moved to a paid plan first", async () => {
    await root("update public.school_subscriptions set plan_key='trial' where school_id=$1", [S]);
    await denied(as(U.platform, "select public.platform_record_plan_payment($1,1,25000,'cash',null)", [S]), /off the Trial plan/);
  });
  test("owner can change invoicing settings; others cannot", async () => {
    await as(U.bursar, "select public.set_invoicing_settings($1,true,21)", [S]);
    assert.equal((await root("select invoice_due_days d from public.school_settings where school_id=$1", [S])).rows[0].d, 21);
    await denied(as(U.plain, "select public.set_invoicing_settings($1,true,10)", [S]), /Permission denied/);
    await denied(as(U.bursar, "select public.set_invoicing_settings($1,true,500)", [S]), /between 0 and 120/);
  });
});
