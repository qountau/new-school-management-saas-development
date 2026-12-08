/**
 * Section 2 deep audit, cycle 1 — the Void affordance must agree with void_invoice
 * (S2-C1-01).
 *
 * MEASURED before the fix: an invoice paid in full and then refunded reads
 * paid_amount = 0 (only confirmed payments count), and the invoice page showed Void
 * whenever paid_amount === 0. `void_invoice` refuses on ANY allocation, reversed ones
 * included, so the page offered a button that could only ever fail with
 * "The invoice has payment history. Reverse or adjust it instead of voiding." — the
 * very thing the user had just done.
 *
 * The predicate now travels with the row as `has_payment_history`, computed by the
 * same query that renders the page, so the button and the function answer the same
 * question.
 *
 *  S2C1D-1  a refunded invoice is NOT voidable, and the DAL says so (button hidden)
 *  S2C1D-2  an untouched invoice IS voidable, and the DAL says so (button shown)
 *  S2C1D-3  a fully paid (unrefunded) invoice is not voidable, and the DAL agrees
 *  S2C1D-4  the flag tracks allocations, not balance: an invoice credited to zero stays
 *           voidable, because a credit is an adjustment rather than payment history
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import "../storage/register.mjs";
import { readFileSync } from "node:fs";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const TAG = randomUUID().slice(0, 8);
const SCHOOL = randomUUID();
const BURSAR = randomUUID();
const HEAD = randomUUID();
let STUDENT, YEAR;

const NOV = "2026-11-15";
const asUser = async (U) => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [U]);
  await c.query("select set_config('app.money_backdate_reason','s2 deep c1',$1)", [true]);
  return c;
};
const newInvoice = (n, total) => pool.query(
  `insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
   values ($1,$2,$3,'TZS',$4,'issued','2026-10-01','2026-10-31',$5) returning id`,
  [SCHOOL, STUDENT, YEAR, total, n]).then((r) => r.rows[0].id);

// The page must gate Void on the server's `has_payment_history`, never on a balance it
// computes itself. Read the shipping source: the bug was a predicate in this file, and a
// test that only re-derives the flag from SQL cannot see the page drift back.
const PAGE = "src/app/(app)/finance/invoices/[id]/page.tsx";
const pageGatesOnHistory = () => {
  // strip comments: the fix's own explanatory note mentions paid_amount === 0
  const src = readFileSync(PAGE, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const gate = /\{canVoid && \(/.test(src);
  const defines = /const canVoid = h\.has_payment_history === false;/.test(src);
  const balanceGuess = /paid_amount\)? === 0|Number\(h\.paid_amount\) === 0/.test(src);
  return { gate, defines, balanceGuess };
};

// The flag itself must come from allocations, not from the balance — the DAL is the
// other half of the bug, and asserting only the page would let it drift back.
const DAL = "src/dal/finance.ts";
const dalComputesFromAllocations = () => {
  const src = readFileSync(DAL, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return {
    allocations: /exists \(select 1 from public\.payment_allocations pa[\s\S]{0,200}?invoice_id = b\.invoice_id\) as has_payment_history/.test(src),
    fromBalance: /paid_amount[^,;\n]{0,40}as has_payment_history/.test(src),
  };
};

// the exact predicate the page now uses (src/dal/finance.ts invoiceDetail)
const dalSaysVoidable = async (inv) => {
  const r = (await pool.query(
    `select exists (select 1 from public.payment_allocations pa
       where pa.school_id = b.school_id and pa.invoice_id = b.invoice_id) as has_payment_history
     from public.invoice_balances b where b.school_id = $1 and b.invoice_id = $2`, [SCHOOL, inv])).rows[0];
  return !r.has_payment_history;
};

before(async () => {
  const c = await pool.connect();
  await c.query("begin"); await c.query("set local session_replication_role = replica");
  await c.query("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [SCHOOL, `S2C1 ${TAG}`, `s2c1-${TAG}`]);
  await c.query("insert into public.school_settings (school_id) values ($1)", [SCHOOL]);
  for (const [U, perms] of [[BURSAR, ["students.view","finance.view","finance.manage_fees","finance.record_payment","finance.manage_expenses","reports.view"]], [HEAD, ["students.view","finance.view","finance.manage_fees","finance.approve_refund","reports.view"]]]) {
    await c.query("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [U, `s2c1-${U.slice(0,8)}@example.invalid`]);
    const m = (await c.query("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [SCHOOL, U])).rows[0].id;
    const r = (await c.query("insert into public.roles (school_id,key,name) values ($1,$2,'Role') returning id", [SCHOOL, `r_${U.slice(0,8)}`])).rows[0].id;
    await c.query("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])", [SCHOOL, r, perms]);
    await c.query("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [SCHOOL, m, r]);
  }
  await c.query("commit"); c.release();
  STUDENT = (await pool.query("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Void','Pupil','male','2011-01-01','active','S2C1-1') returning id", [SCHOOL])).rows[0].id;
  YEAR = (await pool.query("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [SCHOOL])).rows[0].id;
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin"); await c.query("set local session_replication_role = replica");
  await sweepSchool(c, SCHOOL);
  for (const u of [BURSAR, HEAD]) await c.query("delete from auth.users where id = $1", [u]).catch(() => {});
  await c.query("commit"); c.release();
  await pool.end();
});

test("S2C1D-0 the page gates Void on payment history, not on the balance", () => {
  const g = pageGatesOnHistory();
  assert.equal(g.balanceGuess, false,
    "the invoice page must not decide voidability from paid_amount: a refunded invoice reads 0 and the button always fails (S2-C1-01)");
  assert.equal(g.defines, true, "it must derive canVoid from the server's has_payment_history");
  assert.equal(g.gate, true, "and it must actually use that flag to render the Void dialog");
  const d = dalComputesFromAllocations();
  assert.equal(d.fromBalance, false,
    "the DAL must not derive has_payment_history from paid_amount: that is the exact regression S2-C1-01 was");
  assert.equal(d.allocations, true, "it must look at payment_allocations, which is what void_invoice tests");
});

test("S2C1D-1 a refunded invoice is not offered Void, and void_invoice refuses it", async () => {
  const inv = await newInvoice("S2C1-REFUNDED", 60000);
  const b = await asUser(BURSAR);
  await b.query("select public.record_payment($1,$2,60000,'cash',$3,$4,'Office',$5,$6)", [SCHOOL, STUDENT, "RC-R", NOV, "refund-key-1", inv]);
  await b.query("commit"); b.release();
  const h = await asUser(HEAD);
  const pid = (await h.query("select id from public.payments where school_id=$1 and student_id=$2", [SCHOOL, STUDENT])).rows[0].id;
  await h.query("select public.reverse_payment($1,$2,$3,$4,$5)", [SCHOOL, pid, "refund", "parent withdrew, refund the fees", "MPESA-R-1"]);
  await h.query("commit"); h.release();

  const bal = (await pool.query("select paid_amount::text p from public.invoice_balances where invoice_id=$1", [inv])).rows[0];
  assert.equal(Number(bal.p), 0, "a refunded invoice reads paid_amount = 0 — which is exactly why the balance cannot decide this");

  assert.equal(await dalSaysVoidable(inv), false,
    "the page must not offer Void on an invoice with payment history (S2-C1-01)");

  const c = await asUser(BURSAR);
  await assert.rejects(c.query("select public.void_invoice($1,$2,$3)", [SCHOOL, inv, "raised in error, please void"]),
    (e) => e.code === "22023", "and the function refuses it, as it always did");
  await c.query("rollback"); c.release();
});

test("S2C1D-2 an untouched invoice is offered Void and it works", async () => {
  const inv = await newInvoice("S2C1-CLEAN", 40000);
  assert.equal(await dalSaysVoidable(inv), true, "no allocations means no payment history");
  const c = await asUser(BURSAR);
  await c.query("select public.void_invoice($1,$2,$3)", [SCHOOL, inv, "raised in error, voiding now"]);
  const st = (await c.query("select status from public.invoices where id=$1", [inv])).rows[0].status;
  await c.query("commit"); c.release();
  assert.equal(st, "void", "and the button it offers actually succeeds");
});

test("S2C1D-3 a fully paid invoice is not offered Void", async () => {
  const inv = await newInvoice("S2C1-PAID", 30000);
  const b = await asUser(BURSAR);
  await b.query("select public.record_payment($1,$2,30000,'cash',$3,$4,'Office',$5,$6)", [SCHOOL, STUDENT, "RC-P", NOV, "paid-key-01", inv]);
  await b.query("commit"); b.release();
  assert.equal(await dalSaysVoidable(inv), false, "payment history, so no Void");
  const c = await asUser(BURSAR);
  await assert.rejects(c.query("select public.void_invoice($1,$2,$3)", [SCHOOL, inv, "paid, should refuse"]), (e) => e.code === "22023");
  await c.query("rollback"); c.release();
});

test("S2C1D-4 the flag follows allocations, not the balance: a credited-to-zero invoice stays voidable", async () => {
  const inv = await newInvoice("S2C1-CREDITED", 20000);
  const c = await asUser(BURSAR);
  await c.query("select public.adjust_invoice($1,$2,$3,$4,$5,$6)", [SCHOOL, inv, "correction", "decrease", 20000, "raised in error, credited fully"]);
  const row = (await c.query("select amount_due::text d, balance::text b, payment_status s from public.invoice_balances where invoice_id=$1", [inv])).rows[0];
  assert.equal(Number(row.b), 0, "the credit nets the invoice to zero");
  assert.equal(row.s, "paid");
  assert.equal(await dalSaysVoidable(inv), true,
    "a credit is an adjustment, not payment history — void_invoice still allows it, so the button must stay");
  await c.query("select public.void_invoice($1,$2,$3)", [SCHOOL, inv, "credited then voided now"]);
  await c.query("commit"); c.release();
});
