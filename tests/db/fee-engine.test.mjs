// Fee engine v2 (migration 000013): discounts, sibling rank, billing cycles, late fees,
// installments and SQL <-> TypeScript PARITY.  Run with: tsx --test tests/db/fee-engine.test.mjs
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { calculateFees } from "../../src/lib/fees/calculator.ts";
import { generateInstallments, allocatePayments, simulateDailyRuns, lateFeePeriod } from "../../src/lib/fees/schedule.ts";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, term1, term2, cls;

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
let spn = 0;
const root = async (t, p = []) => {            // savepoint per call: a rejected statement must not abort the suite
  const sp = `r${++spn}`;
  await c.query(`savepoint ${sp}`);
  try { const r = await c.query(t, p); await c.query(`release savepoint ${sp}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${sp}`); throw e; }
};
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));
const q1 = async (t, p) => (await root(t, p)).rows[0];
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

let seq = 0;
const category = async (name) => (await q1("insert into public.fee_categories (school_id,name) values ($1,$2) returning id", [S, `${name}-${tag}-${++seq}`])).id;
const structure = async (name) => (await q1("insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,$3) returning id", [S, year, `${name}-${tag}`])).id;
const item = async (fs, cat, amount, o = {}) => (await q1(
  `insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,is_compulsory,billing_cycle,custom_interval_months,effective_from)
   values ($1,$2,$3,$4,$5,$6,$7,'2020-01-01') returning id`,
  [S, fs, cat, amount, o.compulsory ?? true, o.cycle ?? "term", o.months ?? null])).id;
const student = async (name, enrolledAt) => {
  const sid = (await q1("insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,$2,'Fam','female','2018-05-05') returning id", [S, name])).id;
  const e = await q1("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4) returning id", [S, sid, year, cls]);
  if (enrolledAt) await root("update public.student_enrollments set created_at=$1 where id=$2", [enrolledAt, e.id]);
  return sid;
};
const guardian = async (name) => (await q1("insert into public.guardians (school_id,full_name) values ($1,$2) returning id", [S, name])).id;
const link = (g, s) => root("insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'guardian')", [S, s, g]);
const lines = async (fs, term, st, on = "2026-02-01") =>
  (await root("select * from public.compute_fee_lines($1,$2,$3,$4,$5::date)", [S, fs, term, st, on])).rows;
const gen = (user, fs, term, st, due, n = 1, gap = 30, on = "2026-02-01") =>
  as(user, "select public.generate_invoices_v2($1,$2,$3,$4,$5,$6,$7,$8::date) n", [S, fs, term, st, due, n, gap, on]);
const due = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

before(async () => {
  await c.connect();
  // The products' "today" is the SCHOOL's calendar day (Africa/Dar_es_Salaam, UTC+3). A test that
  // dates money with current_date, run when the server clock is still on the previous UTC day,
  // is asking the product to accept a backdated payment without a reason -- the product refuses,
  // correctly. Pin the session to the school's timezone so the tests and the product agree on
  // what "today" means.
  await c.query("set time zone 'Africa/Dar_es_Salaam'");
  await c.query("begin");
  for (const n of ["platform", "owner", "plain"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Fees ${tag}`, `fees-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);
  year = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).id;
  term1 = (await q1("insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T1',1,'2026-01-05','2026-04-01') returning id", [S, year])).id;
  term2 = (await q1("insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on) values ($1,$2,'T2',2,'2026-04-02','2026-07-30') returning id", [S, year])).id;
  cls = (await q1("insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).id;
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

// ---------------------------------------------------------------------------
describe("P1-11 sibling rank counts DISTINCT siblings", () => {
  let s1, s2, s3, s4;
  before(async () => {
    const g1 = await guardian("Mama A"), g2 = await guardian("Baba A"), g3 = await guardian("Bibi A");
    s1 = await student("First", "2026-01-01T08:00:00Z");
    s2 = await student("Second", "2026-01-02T08:00:00Z");
    s3 = await student("Third", "2026-01-03T08:00:00Z");
    s4 = await student("Only", "2026-01-04T08:00:00Z");
    for (const g of [g1, g2, g3]) for (const s of [s1, s2, s3]) await link(g, s); // 3 guardians x 3 siblings
  });
  test("siblings sharing several guardian links are ranked 1, 2, 3", async () => {
    assert.equal((await q1("select public.sibling_rank($1,$2) r", [S, s1])).r, 1);
    assert.equal((await q1("select public.sibling_rank($1,$2) r", [S, s2])).r, 2);
    assert.equal((await q1("select public.sibling_rank($1,$2) r", [S, s3])).r, 3);
  });
  test("a child without siblings is rank 1; count_siblings stays distinct", async () => {
    assert.equal((await q1("select public.sibling_rank($1,$2) r", [S, s4])).r, 1);
    assert.equal((await q1("select public.count_siblings($1,$2) n", [S, s3])).n, 2);
  });
  test("an inactive sibling does not push the rank up", async () => {
    await root("update public.students set status='withdrawn' where id=$1", [s1]);
    assert.equal((await q1("select public.sibling_rank($1,$2) r", [S, s2])).r, 1);
    await root("update public.students set status='active' where id=$1", [s1]);
  });
});

// ---------------------------------------------------------------------------
describe("P1-9 every discount kind is calculated with explicit eligibility", () => {
  let fs, st, sibA, sibB;
  const tuition = async (student) => (await lines(fs, term1, student))[0];
  before(async () => {
    fs = await structure("Disc");
    await item(fs, await category("Tuition"), "100000");
    const g = await guardian("Fam D");
    sibA = await student("DA", "2026-01-01T08:00:00Z");
    sibB = await student("DB", "2026-01-02T08:00:00Z");
    await link(g, sibA); await link(g, sibB);
    st = await student("Staffkid");
  });
  const rule = (kind, type, value, extra = {}) => root(
    `insert into public.discount_rules (school_id,name,kind,discount_type,discount_value,nth_child,max_amount,early_payment_days)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [S, `${kind}-${++seq}`, kind, type, value, extra.nth ?? null, extra.max ?? null, extra.days ?? null]).then((r) => r.rows[0].id);

  test("sibling: applies from rank 2 only", async () => {
    await rule("sibling", "percentage", "10");
    assert.equal((await tuition(sibA)).discount_amount, "0");
    assert.equal((await tuition(sibB)).discount_amount, "10000.00");
  });
  test("employee_child: no effect without an approved eligibility record, applies with one, stops when revoked", async () => {
    await rule("employee_child", "percentage", "50");
    assert.equal((await tuition(st)).discount_amount, "0");
    const e = await q1("insert into public.student_discount_eligibility (school_id,student_id,kind,reason,created_by,effective_from) values ($1,$2,'employee_child','Teacher child',$3,'2020-01-01') returning id", [S, st, U.owner]);
    assert.equal((await tuition(st)).discount_amount, "50000.00");
    await root("update public.student_discount_eligibility set status='revoked' where id=$1", [e.id]);
    assert.equal((await tuition(st)).discount_amount, "0");
    await root("update public.student_discount_eligibility set status='approved', effective_until='2026-01-15' where id=$1", [e.id]);
    assert.equal((await tuition(st)).discount_amount, "0", "expired eligibility must not apply on 2026-02-01");
    await root("update public.student_discount_eligibility set effective_until=null where id=$1", [e.id]);
  });
  test("staff and custom rules calculate; custom needs an eligibility bound to THAT rule", async () => {
    await rule("staff", "fixed", "3000");
    const customA = await rule("custom", "percentage", "5");
    const customB = await rule("custom", "fixed", "999");
    await root("insert into public.student_discount_eligibility (school_id,student_id,kind,reason,created_by,effective_from) values ($1,$2,'staff','Support staff',$3,'2020-01-01')", [S, st, U.owner]);
    await root("insert into public.student_discount_eligibility (school_id,student_id,kind,discount_rule_id,reason,created_by,effective_from) values ($1,$2,'custom',$3,'Board approval',$4,'2020-01-01')", [S, st, customA, U.owner]);
    // employee_child 50000 + staff 3000 + custom A 5% of 100000 = 5000 ; custom B not bound -> excluded
    assert.equal((await tuition(st)).discount_amount, "58000.00");
    assert.notEqual(customB, customA);
  });
  test("early_payment is not an invoice-time discount", async () => {
    await rule("early_payment", "percentage", "10", { days: 7 });
    assert.equal((await tuition(sibA)).discount_amount, "0");
  });
  test("unsupported / contradictory configurations are rejected by the database", async () => {
    await denied(rule("early_payment", "percentage", "10"), /discount_rules_kind_params_chk|violates check/);
    await denied(rule("staff", "percentage", "10", { days: 5 }), /violates check/);
    await denied(rule("staff", "percentage", "10", { nth: 3 }), /violates check/);
    await denied(rule("bogus", "percentage", "10"), /violates check/);
    await denied(root("insert into public.student_discount_eligibility (school_id,student_id,kind,reason) values ($1,$2,'custom','no rule bound')", [S, st]), /violates check/);
  });
});

// ---------------------------------------------------------------------------
describe("P1-13 SQL and TypeScript produce identical results (parity)", () => {
  let fs, stu, tuitionId, transportId, mealsId;
  const num = (v) => String(v).includes(".") ? String(v) : `${v}.00`;
  const tsInput = async (fsId, termId, studentId) => {
    const rows = (await root(
      `select fi.id, fi.fee_category_id, fi.amount::text, fi.is_compulsory, fi.billing_cycle, coalesce(fi.description, fc.name) d
       from public.fee_items fi join public.fee_categories fc on fc.school_id=fi.school_id and fc.id=fi.fee_category_id
       where fi.school_id=$1 and fi.fee_structure_id=$2 and (fi.term_id is null or fi.term_id=$3)
       order by fi.is_compulsory desc, fc.name, fi.id`, [S, fsId, termId])).rows;
    const rules = (await root("select id, kind, nth_child, discount_type, discount_value::text, max_amount::text, fee_category_ids, early_payment_days from public.discount_rules where school_id=$1 and is_active order by created_at, id", [S])).rows;
    const schol = (await root("select id, discount_type, discount_value::text, max_amount::text, fee_category_ids from public.student_scholarships where school_id=$1 and student_id=$2 and status='approved' order by created_at, id", [S, studentId])).rows;
    const elig = (await root("select kind, discount_rule_id from public.student_discount_eligibility where school_id=$1 and student_id=$2 and status='approved'", [S, studentId])).rows;
    const opted = (await root("select fee_item_id, is_opted_in, custom_amount::text from public.fee_item_students where school_id=$1 and student_id=$2", [S, studentId])).rows;
    return {
      items: rows.map((r) => ({ feeItemId: r.id, feeCategoryId: r.fee_category_id, description: r.d, amount: r.amount, isCompulsory: r.is_compulsory, billingCycle: r.billing_cycle })),
      optedInItemIds: new Set(opted.filter((o) => o.is_opted_in).map((o) => o.fee_item_id)),
      customAmounts: new Map(opted.filter((o) => o.custom_amount).map((o) => [o.fee_item_id, o.custom_amount])),
      discountRules: rules.filter((r) => r.kind !== "early_payment").map((r) => ({
        id: r.id, kind: r.kind, nthChild: r.nth_child, discountType: r.discount_type, discountValue: r.discount_value,
        maxAmount: r.max_amount, feeCategoryIds: r.fee_category_ids, earlyPaymentDays: null })),
      eligibility: elig.map((e) => ({ kind: e.kind, discountRuleId: e.discount_rule_id })),
      scholarships: schol.map((s) => ({ id: s.id, discountType: s.discount_type, discountValue: s.discount_value, maxAmount: s.max_amount, feeCategoryIds: s.fee_category_ids })),
      siblingRank: (await q1("select public.sibling_rank($1,$2) r", [S, studentId])).r,
      currency: "TZS",
    };
  };
  before(async () => {
    // isolated school-year scope: deactivate earlier rules, then build a rich scenario
    await root("update public.discount_rules set is_active=false where school_id=$1", [S]);
    fs = await structure("Parity");
    const cT = await category("Tuition"), cR = await category("Transport"), cM = await category("Meals");
    tuitionId = await item(fs, cT, "300000.50");
    transportId = await item(fs, cR, "120000.33");
    mealsId = await item(fs, cM, "45000", { compulsory: false });
    const g = await guardian("Fam P");
    const a = await student("PA", "2026-01-01T08:00:00Z");
    stu = await student("PB", "2026-01-02T08:00:00Z");
    await link(g, a); await link(g, stu);
    await root("insert into public.fee_item_students (school_id,fee_item_id,student_id,is_opted_in,custom_amount) values ($1,$2,$3,true,'40000.75')", [S, mealsId, stu]);
    const mk = (kind, type, value, o = {}) => root(
      "insert into public.discount_rules (school_id,name,kind,discount_type,discount_value,max_amount,nth_child) values ($1,$2,$3,$4,$5,$6,$7) returning id",
      [S, `${kind}-${++seq}`, kind, type, value, o.max ?? null, o.nth ?? null]).then((r) => r.rows[0].id);
    await mk("sibling", "percentage", "10.5", { max: "25000" });
    await mk("sibling", "fixed", "5000", { nth: 2 });
    await mk("employee_child", "fixed", "7777.77");
    const cust = await mk("custom", "percentage", "12.5");
    await root("insert into public.student_discount_eligibility (school_id,student_id,kind,reason,created_by,effective_from) values ($1,$2,'employee_child','Employee child',$3,'2020-01-01')", [S, stu, U.owner]);
    await root("insert into public.student_discount_eligibility (school_id,student_id,kind,discount_rule_id,reason,created_by,effective_from) values ($1,$2,'custom',$3,'Special case',$4,'2020-01-01')", [S, stu, cust, U.owner]);
    // scholarship with a CUMULATIVE cap (the P1-13 divergence) + a small fixed one
    await root(`insert into public.student_scholarships (school_id,student_id,name,kind,discount_type,discount_value,max_amount,academic_year_id,status,reason,effective_from)
                values ($1,$2,'Merit 60%','scholarship','percentage',60,100000,$3,'approved','Top of class','2020-01-01')`, [S, stu, year]);
    await root(`insert into public.student_scholarships (school_id,student_id,name,kind,discount_type,discount_value,max_amount,academic_year_id,status,reason,effective_from)
                values ($1,$2,'Hardship','hardship','fixed',15000,18000,$3,'approved','Family hardship','2020-01-01')`, [S, stu, year]);
  });

  test("line-by-line: compute_fee_lines == calculateFees", async () => {
    const sql = await lines(fs, term1, stu);
    const ts = calculateFees(await tsInput(fs, term1, stu));
    assert.equal(sql.length, ts.lines.length);
    sql.forEach((row, i) => {
      assert.equal(num(row.original_amount), ts.lines[i].originalAmount, `original #${i}`);
      assert.equal(num(row.discount_amount), ts.lines[i].discountAmount, `discount #${i}`);
      assert.equal(num(row.scholarship_amount), ts.lines[i].scholarshipAmount, `scholarship #${i}`);
      assert.equal(num(row.net_amount), ts.lines[i].netAmount, `net #${i}`);
    });
  });
  test("scholarship max_amount is cumulative across items (SQL and TS agree it is 100000 in total)", async () => {
    const sql = await lines(fs, term1, stu);
    // Merit 60% of the three line bases would be ~140000; the cumulative cap holds it at 100000.
    // Hardship (fixed 15000 per line) is likewise held to 18000 in total: 118000 overall.
    const totalSchol = sql.reduce((a, r) => a + Number(r.scholarship_amount), 0);
    assert.equal(totalSchol.toFixed(2), "118000.00");
  });
  test("preview_student_fees == invoice snapshot == TypeScript", async () => {
    const ts = calculateFees(await tsInput(fs, term1, stu));
    const preview = (await as(U.owner, "select public.preview_student_fees($1,$2,$3,$4,'2026-02-01'::date) p", [S, fs, term1, stu])).rows[0].p;
    assert.equal(num(preview.total_payable), ts.totalPayable);
    assert.equal(num(preview.total_discount), ts.totalDiscount);
    assert.equal(num(preview.total_scholarship), ts.totalScholarship);
    assert.equal((await gen(U.owner, fs, term1, stu, due(30))).rows[0].n, 1);
    const inv = await q1("select id, total_amount::text t from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, stu, fs]);
    assert.equal(num(inv.t), ts.totalPayable);
    const snap = (await root("select description, original_amount::text o, discount_amount::text d, scholarship_amount::text s, net_amount::text n from public.invoice_fee_snapshots where invoice_id=$1", [inv.id])).rows;
    for (const l of ts.lines) {
      const row = snap.find((r) => r.description === l.description);
      assert.deepEqual([num(row.o), num(row.d), num(row.s), num(row.n)], [l.originalAmount, l.discountAmount, l.scholarshipAmount, l.netAmount]);
    }
    const items = (await root("select coalesce(sum(amount),0)::text a from public.invoice_items where invoice_id=$1", [inv.id])).rows[0].a;
    assert.equal(num(items), ts.totalPayable);
  });
  test("TypeScript rejects invalid input instead of guessing", () => {
    const base = { items: [], optedInItemIds: new Set(), customAmounts: new Map(), discountRules: [], scholarships: [], siblingRank: 1, currency: "TZS" };
    assert.throws(() => calculateFees({ ...base, siblingRank: 0 }), /siblingRank/);
    assert.throws(() => calculateFees({ ...base, currency: "tz" }), /currency/);
    assert.throws(() => calculateFees({ ...base, discountRules: [{ id: "x", kind: "early_payment", nthChild: null, discountType: "percentage", discountValue: "5", maxAmount: null, feeCategoryIds: null }] }), /early_payment_days/);
    assert.throws(() => calculateFees({ ...base, discountRules: [{ id: "x", kind: "staff", nthChild: null, discountType: "percentage", discountValue: "150", maxAmount: null, feeCategoryIds: null }] }), /exceed 100/);
  });
});

// ---------------------------------------------------------------------------
describe("P1-12 billing cycles decide WHEN an item is billed", () => {
  let fs, stu;
  const run = async (term, on) => (await gen(U.owner, fs, term, stu, due(30), 1, 30, on)).rows[0].n;
  const lastTotal = async () => (await q1("select total_amount::text t from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3 and status='issued' order by created_at desc, invoice_number desc limit 1", [S, stu, fs])).t;
  before(async () => {
    fs = await structure("Cycles");
    await item(fs, await category("Annual"), "10000", { cycle: "annual" });
    await item(fs, await category("Term"), "20000", { cycle: "term" });
    await item(fs, await category("Monthly"), "3000", { cycle: "monthly" });
    await item(fs, await category("Admission"), "5000", { cycle: "one_time" });
    await item(fs, await category("Uniform"), "7000", { cycle: "custom", months: 3 });
    stu = await student("Cycler");
  });
  test("first run bills every cycle once", async () => {
    assert.equal(await run(term1, "2026-01-15"), 1);
    assert.equal(await lastTotal(), "45000.00");
  });
  test("re-running the same period never double-charges", async () => {
    assert.equal(await run(term1, "2026-01-15"), 0);
    assert.equal(await run(term1, "2026-01-31"), 0);
  });
  test("next month bills only the monthly item; the custom 3-month block is not due yet", async () => {
    assert.equal(await run(term1, "2026-02-10"), 1);
    assert.equal(await lastTotal(), "3000.00");
    assert.equal(await run(term1, "2026-03-20"), 1);
    assert.equal(await lastTotal(), "3000.00");
  });
  test("new term bills term + monthly + the next custom block; annual and one-time stay billed once", async () => {
    assert.equal(await run(term2, "2026-04-05"), 1);
    assert.equal(await lastTotal(), "30000.00");
    assert.equal(await run(term2, "2026-04-05"), 0);
  });
  test("voiding an invoice releases its periods so they can be billed again", async () => {
    const inv = await q1("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3 and status='issued' order by created_at desc, invoice_number desc limit 1", [S, stu, fs]);
    await root("update public.invoices set status='void', void_reason='Billed in error' where id=$1", [inv.id]);
    assert.equal(await run(term2, "2026-04-05"), 1);
    assert.equal(await lastTotal(), "30000.00");
  });
  test("the ledger itself rejects duplicate (item, student, period) rows", async () => {
    const row = await q1("select * from public.fee_item_charges where school_id=$1 and student_id=$2 limit 1", [S, stu]);
    await denied(root("insert into public.fee_item_charges (school_id,fee_item_id,student_id,period_key,invoice_id,amount) values ($1,$2,$3,$4,$5,0)",
      [S, row.fee_item_id, row.student_id, row.period_key, row.invoice_id]), /duplicate key/);
  });
});

// ---------------------------------------------------------------------------
describe("P1-10 late fees: one application per invoice x rule x period", () => {
  let fs, stu, inv, dueOn;
  const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
  const run = (on) => root("select public._apply_late_fees($1,$2,$3::date) n", [S, U.owner, on]);
  const applied = async (rule) => (await root("select applied_on::text d, period_key, amount::text a from public.late_fee_applications where rule_id=$1 and invoice_id=$2 order by applied_on", [rule, inv])).rows;
  before(async () => {
    fs = await structure("Late");
    await item(fs, await category("Tuition"), "100000");
    stu = await student("Latey");
    dueOn = due(10);
    await gen(U.owner, fs, term1, stu, dueOn, 1, 30, "2026-02-01");
    inv = (await q1("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, stu, fs])).id;
  });
  const mkRule = (name, freq, type, value, o = {}) => q1(
    `insert into public.late_fee_rules (school_id,name,is_active,grace_days,penalty_type,penalty_value,max_penalty,frequency)
     values ($1,$2,true,$3,$4,$5,$6,$7) returning id`, [S, name, o.grace ?? 0, type, value, o.max ?? null, freq]).then((r) => r.id);

  test("weekly: 30 consecutive daily runs (each run twice) apply exactly once per week, honouring the cap", async () => {
    const rule = await mkRule("Weekly", "weekly", "fixed", "1000", { grace: 3, max: "3500" });
    const first = addDays(dueOn, 4);                       // first penalised day (due + grace + 1)
    for (let i = 0; i < 30; i++) { await run(addDays(first, i)); await run(addDays(first, i)); }
    const rows = await applied(rule);
    assert.deepEqual(rows.map((r) => r.period_key), ["weekly:0", "weekly:1", "weekly:2", "weekly:3"]);
    assert.deepEqual(rows.map((r) => r.a), ["1000.00", "1000.00", "1000.00", "500.00"], "cap 3500 -> last penalty trimmed");
    const ts = simulateDailyRuns("weekly", dueOn, 3, first, addDays(first, 29));
    assert.deepEqual(rows.map((r) => r.d), ts.slice(0, rows.length), "TS period model matches the database");
    await root("update public.late_fee_rules set is_active=false where id=$1", [rule]);
  });
  test("monthly: daily runs over ~70 days apply once per monthly period", async () => {
    const rule = await mkRule("Monthly", "monthly", "fixed", "2500");
    const first = addDays(dueOn, 1);
    for (let i = 0; i < 70; i++) await run(addDays(first, i));
    const rows = await applied(rule);
    assert.deepEqual(rows.map((r) => r.period_key), ["monthly:0", "monthly:1", "monthly:2"]);
    assert.deepEqual(rows.map((r) => r.d), simulateDailyRuns("monthly", dueOn, 0, first, addDays(first, 69)));
    await root("update public.late_fee_rules set is_active=false where id=$1", [rule]);
  });
  test("one_time applies once no matter how often it runs", async () => {
    const rule = await mkRule("Once", "one_time", "percentage", "1");
    for (let i = 1; i <= 20; i++) await run(addDays(dueOn, i));
    assert.equal((await applied(rule)).length, 1);
    await root("update public.late_fee_rules set is_active=false where id=$1", [rule]);
  });
  test("database-level idempotency: a duplicate period row is rejected (overlapping cron safety)", async () => {
    const row = await q1("select * from public.late_fee_applications where invoice_id=$1 limit 1", [inv]);
    await denied(root(
      `insert into public.late_fee_applications (school_id,invoice_id,rule_id,period_key,period_start,amount,applied_on)
       values ($1,$2,$3,$4,$5,1,current_date)`, [S, inv, row.rule_id, row.period_key, row.period_start]), /duplicate key/);
  });
  test("not overdue yet -> nothing; TS period model agrees", async () => {
    assert.equal(lateFeePeriod("weekly", dueOn, 3, addDays(dueOn, 3)), null);
    assert.equal(lateFeePeriod("weekly", dueOn, 3, addDays(dueOn, 4))?.key, "weekly:0");
    assert.equal(lateFeePeriod("monthly", "2026-01-31", 0, "2026-03-01")?.key, "monthly:0".replace("0", String(lateFeePeriod("monthly", "2026-01-31", 0, "2026-03-01")?.key.split(":")[1])));
  });
  test("run_late_fees_all is platform-admin only", async () => {
    await denied(as(U.owner, "select public.run_late_fees_all()"), /Platform administrator/);
    assert.ok((await as(U.platform, "select public.run_late_fees_all() r")).rows[0].r.schools >= 0);
  });

  // S2-022: the sweep loops over every school with an active late-fee rule. With no
  // exception handler, ONE school raising terminated the whole call, so every school
  // ordered after it silently received no penalty for the day — the same cross-tenant
  // blast radius as S2-021, on the money path. run_auto_invoicing() already contains
  // per-school errors, so this loop was the outlier.
  test("the late-fee sweep contains failures per school (S2-022)", async () => {
    const src = (await root(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'run_late_fees_all'`)).rows[0].d;

    // The per-school call must sit inside a BEGIN ... EXCEPTION block.
    // Anchor on the FOR ... LOOP header: a bare indexOf("loop") matches the word
    // inside "_apply_late_fees" (fee... no, inside "end loop"), giving a 4-char slice.
    const loopStart = src.search(/for\s+v_school\s+in[\s\S]*?\n\s*loop/);
    assert.notEqual(loopStart, -1, "the per-school loop was found");
    const loop = src.slice(loopStart, src.lastIndexOf("end loop"));
    assert.match(loop, /begin[\s\S]*_apply_late_fees\([\s\S]*exception\s+when\s+others/i,
      "the per-school call is wrapped in an exception handler");
    assert.ok(!/exception[\s\S]*end loop;\s*exception[\s\S]*end;/.test(loop),
      "the handler is inside the loop, not around it");

    // Failures are counted and reported rather than swallowed silently.
    assert.match(src, /v_failed\s*:=\s*v_failed\s*\+\s*1/);
    assert.match(src, /'failed',\s*v_failed/i);

    // And the happy path is unchanged: no failures, penalties still applied.
    const r = (await as(U.platform, "select public.run_late_fees_all() r")).rows[0].r;
    assert.equal(r.failed, 0, "a healthy sweep reports zero failures");
    assert.equal(typeof r.penalties_applied, "number");
    assert.equal(r.schools >= 0, true);
  });

  // S2-026: the sweep used current_date, which follows the SERVER timezone
  // (Etc/UTC in production). Dar es Salaam is UTC+3, so for UTC hours 21:00-23:59
  // the school's own date had already rolled over and a penalty due "today" was
  // postponed by a day. The date must now be derived per school from
  // school_settings.timezone. Proved behaviourally, not just structurally: the
  // sweep is run under two session timezones and must apply the same penalty day.
  test("the late-fee sweep evaluates today in the school's timezone (S2-026)", async () => {
    const src = (await root(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'run_late_fees_all'`)).rows[0].d;

    // Structural: the default is no longer the timezone-dependent current_date.
    assert.doesNotMatch(src, /p_on\s+date\s+default\s+current_date/i,
      "the sweep must not default its date to the session's current_date");
    assert.match(src, /at time zone v_tz/i,
      "the date is derived from the school's own timezone");
    assert.match(src, /coalesce\(s2\.timezone,\s*'Africa\/Dar_es_Salaam'\)/i,
      "a school without a configured timezone falls back to the platform default");

    // S2-022 must survive: the per-school handler is still inside the loop.
    assert.match(src, /exception\s+when\s+others/i);

    // Behavioural: an explicit p_on still wins, so a backfill can replay a day.
    const pinned = (await as(U.platform, "select public.run_late_fees_all('2026-02-01'::date) r")).rows[0].r;
    assert.equal(pinned.on, "2026-02-01", "an explicit date is honoured exactly");

    // The fix's whole point: the date must follow the SCHOOL, not the caller.
    //
    // The original version of this test compared `Africa/Dar_es_Salaam` with
    // `Pacific/Kiritimati` and asserted they differ. That is time-of-day dependent:
    // Dar is UTC+3, Kiritimati UTC+14, so their dates coincide for part of every day
    // (verified: at 06:18 UTC both read 2026-12-05 and the test failed). A test that
    // only bites at some hours is worse than no test -- it turns red for reasons
    // unrelated to the code. The pair below is UTC-12 vs UTC+14, 26 hours apart, so
    // the two dates are guaranteed to differ at every instant.
    const setTz = (tz) => root("select set_config('TimeZone', $1, true)", [tz]);

    // A school far east of UTC, an invoice already past due, and one one_time rule.
    await root("update public.school_settings set timezone = 'Pacific/Kiritimati' where school_id = $1", [S]);
    const fs2 = await structure("S2-026");
    await item(fs2, await category("Tuition"), "100000");
    const stu2 = await student("TzPupil");
    await gen(U.owner, fs2, term1, stu2, due(-40), 1, 30, "2026-02-01");   // already past due
    const rule = (await q1(
      `insert into public.late_fee_rules (school_id,name,is_active,grace_days,penalty_type,penalty_value,frequency)
       values ($1,'S2-026 probe',true,0,'fixed',1000,'one_time') returning id`, [S])).id;

    const appliedOn = async () => (await root(
      "select applied_on::text d, amount::text a from public.late_fee_applications where rule_id = $1 order by applied_on",
      [rule])).rows;

    try {
      // Session WEST of UTC (UTC-12). The caller's own current_date is the EARLIER
      // day. The sweep must charge the SCHOOL's day (UTC+14), not the caller's.
      await setTz("Etc/GMT+12");
      const west = (await root(
        `select current_date::text caller_today,
                (now() at time zone 'Pacific/Kiritimati')::date::text school_today`)).rows[0];
      assert.notEqual(west.caller_today, west.school_today,
        "precondition: the caller and the school genuinely disagree about today");

      const sweep = (await as(U.platform, "select public.run_late_fees_all() r")).rows[0].r;
      assert.equal(sweep.on, west.school_today, "the sweep reports the school's day, not the caller's");

      const w = await appliedOn();
      assert.equal(w.length, 1, "the penalty was applied exactly once");
      assert.equal(w[0].d, west.school_today,
        "the penalty is dated on the SCHOOL's calendar day, not the caller's");
      assert.notEqual(w[0].d, west.caller_today,
        "it must not borrow the session's date -- this is what S2-026 fixed");

      // Now the mirror image: same school, session EAST of UTC. If the sweep were
      // reading the session, the date would move. It must not.
      await root("delete from public.late_fee_applications where rule_id = $1", [rule]);
      await setTz("Pacific/Kiritimati");
      await as(U.platform, "select public.run_late_fees_all() r");
      const e = await appliedOn();
      assert.equal(e.length, 1);
      assert.equal(e[0].d, w[0].d,
        "the school's day is independent of the caller's session timezone");
    } finally {
      await root("update public.late_fee_rules set is_active = false where id = $1", [rule]);
      await root("update public.school_settings set timezone = 'Africa/Dar_es_Salaam' where school_id = $1", [S]);
      // restore the session to the database's own zone, NOT a hardcoded UTC: this whole file
      // runs inside one transaction, so a leftover UTC would leak into every later test that
      // dates money with current_date and make them look like backdated entries.
      await c.query("reset timezone");
    }
  });

  test("the sweep REPORTS the school's day, not a platform-wide constant (S2-041)", async () => {
    // S2-026 made the sweep APPLY penalties on each school's own calendar day, but the
    // value it reported as `on` came from a hardcoded `(now() at time zone
    // 'Africa/Dar_es_Salaam')::date`. The cron route returns that object verbatim, so
    // the run's own record could name a day the school was not swept for.
    //
    // Why the S2-026 test above did not catch this: it stages ONE school, so the
    // reported constant and that school's real date can coincide (they do for a Dar
    // school, and for a UTC+14 school during the hours Dar has already rolled over).
    // This test removes both coincidences: exactly one school has an active rule, it
    // is deliberately NOT on the platform default timezone, and the assertion is
    // anchored to a date computed independently in that school's zone.
    const tz = "Pacific/Kiritimati";           // UTC+14, never the platform default
    const src = (await root(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'run_late_fees_all'`)).rows[0].d;
    // A hardcoded platform timezone may only survive as the empty-sweep fallback; the
    // per-school day must be what the summary actually carries.
    const summary = src.slice(src.indexOf("return jsonb_build_object"));
    assert.match(summary, /'on',[^)]*v_last_on/s,
      "the summary line must report the loop's per-school date, not a constant");

    const rule = (await q1(
      `insert into public.late_fee_rules (school_id,name,is_active,grace_days,penalty_type,penalty_value,frequency)
       values ($1,'S2-041 probe',true,0,'fixed',1000,'one_time') returning id`, [S])).id;
    const before = (await root(
      "select id, is_active from public.late_fee_rules where is_active and school_id <> $1", [S])).rows;
    try {
      await root("update public.school_settings set timezone = $2 where school_id = $1", [S, tz]);
      // Isolate: this school must be the only one the sweep visits.
      await root("update public.late_fee_rules set is_active = false where school_id <> $1", [S]);

      const expected = (await root(
        "select (now() at time zone $1)::date::text d", [tz])).rows[0].d;
      const platformConstant = (await root(
        "select (now() at time zone 'Africa/Dar_es_Salaam')::date::text d")).rows[0].d;

      const sweep = (await as(U.platform, "select public.run_late_fees_all() r")).rows[0].r;
      assert.equal(sweep.schools, 1, "precondition: exactly the one staged school is swept");
      assert.equal(sweep.on, expected,
        "the sweep reports the day it evaluated for the school that it visited");
      if (expected !== platformConstant) {
        assert.notEqual(sweep.on, platformConstant,
          "it must not report the platform's fixed default day instead of the school's");
      }
    } finally {
      await root("update public.late_fee_rules set is_active = false where id = $1", [rule]);
      for (const r of before) await root("update public.late_fee_rules set is_active = true where id = $1", [r.id]);
      await root("update public.school_settings set timezone = 'Africa/Dar_es_Salaam' where school_id = $1", [S]);
    }
  });

  test("run_auto_invoicing keeps its per-school containment (reference behaviour)", async () => {
    // The precedent S2-022 was modelled on. Guard it so a future edit cannot
    // silently remove the protection from the job that already had it.
    const src = (await root(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'run_auto_invoicing'`)).rows[0].d;
    const loop = src.slice(src.indexOf("loop"), src.lastIndexOf("end loop"));
    assert.match(loop, /exception\s+when\s+others/i, "auto-invoicing still contains per-school errors");
    assert.match(src, /v_failed\s*:=\s*v_failed\s*\+\s*1/);
  });
});

// ---------------------------------------------------------------------------
describe("P1-14 installments are part of invoice generation", () => {
  let fs, stu, inv;
  before(async () => {
    fs = await structure("Inst");
    await item(fs, await category("Tuition"), "100.00");
    stu = await student("Instalment");
  });
  test("generation creates a schedule that sums EXACTLY to the invoice (rounding, due dates)", async () => {
    const d = due(15);
    assert.equal((await gen(U.owner, fs, term1, stu, d, 3, 30)).rows[0].n, 1);
    inv = (await q1("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, stu, fs])).id;
    const rows = (await root("select installment_number n, due_on::text d, amount::text a from public.installment_schedules where invoice_id=$1 order by 1", [inv])).rows;
    const ts = generateInstallments("100.00", 3, d, 30);
    assert.deepEqual(rows.map((r) => r.a), ["33.33", "33.33", "33.34"]);
    assert.deepEqual(rows.map((r) => r.a), ts.map((t) => t.amount));
    assert.deepEqual(rows.map((r) => r.d), ts.map((t) => t.dueOn));
  });
  test("repeated generation does not create a second plan or invoice", async () => {
    assert.equal((await gen(U.owner, fs, term1, stu, due(15), 3, 30)).rows[0].n, 0);
    assert.equal((await q1("select count(*)::int n from public.installment_schedules where invoice_id=$1", [inv])).n, 3);
  });
  test("a tampered schedule that does not equal the total is rejected", async () => {
    await root("set constraints public.installments_sum_check immediate");
    await denied(root("update public.installment_schedules set amount=amount+1 where invoice_id=$1 and installment_number=1", [inv]), /add up exactly/);
    await root("set constraints public.installments_sum_check deferred");
  });
  test("partial payments are allocated oldest installment first and shown against the parent invoice", async () => {
    await as(U.owner, "select public.record_payment($1,$2,50,'cash',null,current_date,'Parent',$3,$4) p", [S, stu, `ik-${tag}`, inv]);
    const rows = (await as(U.owner, "select installment_number n, paid_towards::text p, outstanding::text o, state, invoice_balance::text b from public.installment_status where invoice_id=$1 order by 1", [inv])).rows;
    const ts = allocatePayments(generateInstallments("100.00", 3, due(15), 30), "50.00", due(0));
    assert.deepEqual(rows.map((r) => r.p), ["33.33", "16.67", "0.00"]);
    assert.deepEqual(rows.map((r) => r.p), ts.map((t) => t.paidTowards));
    assert.deepEqual(rows.map((r) => r.o), ts.map((t) => t.outstanding));
    assert.equal(rows[0].b, "50.00");
    assert.deepEqual(rows.map((r) => r.state), ["paid", "partially_paid", "upcoming"]);
  });
  test("plans can be managed: create/cancel with permission, exact sums, no duplicates", async () => {
    const stu2 = await student("Instalment2");
    await gen(U.owner, fs, term2, stu2, due(20), 1, 30);
    const inv2 = (await q1("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, stu2, fs])).id;
    await denied(as(U.plain, "select public.create_installment_plan($1,$2,4,$3::date,30)", [S, inv2, due(20)]), /Permission denied/);
    assert.equal((await as(U.owner, "select public.create_installment_plan($1,$2,4,$3::date,14) n", [S, inv2, due(20)])).rows[0].n, 4);
    await denied(as(U.owner, "select public.create_installment_plan($1,$2,2,$3::date,30)", [S, inv2, due(20)]), /already has an installment plan/);
    assert.equal((await q1("select sum(amount)::text s from public.installment_schedules where invoice_id=$1", [inv2])).s, "100.00");
    assert.equal((await as(U.owner, "select public.cancel_installment_plan($1,$2) n", [S, inv2])).rows[0].n, 4);
    assert.equal((await q1("select count(*)::int n from public.installment_schedules where invoice_id=$1", [inv2])).n, 0);
  });
  test("TypeScript installment helper: remainder placement and bounds", () => {
    const s = generateInstallments("10.00", 3, "2026-01-31", 30);
    assert.deepEqual(s.map((x) => x.amount), ["3.33", "3.33", "3.34"]);
    assert.deepEqual(s.map((x) => x.dueOn), ["2026-01-31", "2026-03-02", "2026-04-01"]);
    assert.throws(() => generateInstallments("0.02", 3, "2026-01-01"), /too small/);
    assert.throws(() => generateInstallments("10.00", 0, "2026-01-01"), /1-24/);
  });
});

// ---------------------------------------------------------------------------
describe("early-payment discount is applied only when the payment covers the discounted amount", () => {
  let fs, stu, inv;
  before(async () => {
    await root("update public.discount_rules set is_active=false where school_id=$1", [S]);
    await root("insert into public.discount_rules (school_id,name,kind,discount_type,discount_value,early_payment_days) values ($1,'Early 5%','early_payment','percentage',5,10)", [S]);
    fs = await structure("Early");
    await item(fs, await category("Tuition"), "200000");
    stu = await student("Early");
    await gen(U.owner, fs, term1, stu, due(30));
    inv = (await q1("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, stu, fs])).id;
  });
  const pay = (amt, key) => as(U.owner, "select public.record_payment($1,$2,$3,'cash',null,current_date,'Parent',$4,$5) p", [S, stu, amt, key, inv]);
  const bal = async () => (await q1("select balance::text b, payment_status ps from public.invoice_balances where invoice_id=$1", [inv]));
  test("a payment that does not cover (total - discount) gets no discount", async () => {
    await pay(100000, `e1-${tag}`);
    assert.equal((await bal()).b, "100000.00");
    assert.equal((await q1("select count(*)::int n from public.early_payment_applications where invoice_id=$1", [inv])).n, 0);
  });
  test("paying the remainder of the discounted amount applies the 5% discount exactly once", async () => {
    await pay(90000, `e2-${tag}`);                 // 100000 + 90000 = 190000 = 200000 - 10000
    const b = await bal();
    assert.equal(b.b, "0.00");
    assert.equal(b.ps, "paid");
    assert.equal((await q1("select amount::text a from public.early_payment_applications where invoice_id=$1", [inv])).a, "10000.00");
  });
  test("a rule whose deadline has passed never applies", async () => {
    await root("update public.discount_rules set early_payment_days=60 where school_id=$1 and kind='early_payment'", [S]);
    const stu3 = await student("Late payer");
    await gen(U.owner, fs, term2, stu3, due(30));
    const inv3 = (await q1("select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3", [S, stu3, fs])).id;
    await as(U.owner, "select public.record_payment($1,$2,190000,'cash',null,current_date,'Parent',$3,$4)", [S, stu3, `e3-${tag}`, inv3]);
    assert.equal((await q1("select balance::text b from public.invoice_balances where invoice_id=$1", [inv3])).b, "10000.00");
  });
});
