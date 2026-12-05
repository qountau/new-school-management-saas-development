// S2-071: the sweep. Every financial mutation a browser can reach is either a permissioned RPC
// or a table the application role cannot write at all. This test fails if a future grant opens a
// direct write path, which is precisely how a "silent mutation" would appear.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
let S, head, acc, sp = 0;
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
// sqlstate + message, so a probe cannot pass just because a statement happened to affect nothing
const attempt = async (u, t, p = []) => {
  try { const r = await as(u, t, p); return { ok: true, n: r.rowCount }; }
  catch (e) { return { ok: false, code: e.code, msg: e.message }; }
};
const FINANCIAL_TABLES = [
  "payments", "payment_allocations", "payment_reversals", "payment_verifications", "receipts",
  "invoices", "invoice_items", "invoice_adjustments", "invoice_fee_snapshots",
  "expenses", "expense_categories", "financial_periods", "financial_period_events",
  "late_fee_applications", "early_payment_applications", "discount_rules",
  "unmatched_payments", "unmatched_payment_resolutions", "unmatched_payment_observations",
  "gateway_orders",
];

before(async () => {
  await c.connect();
  await c.query("begin");
  const admin = (await root("insert into auth.users (id,email) values ($1,$2) returning id", [randomUUID(), `t-adm.${tag}@t.local`])).rows[0].id;
  await root("insert into public.platform_admins (user_id) values ($1)", [admin]);
  await as(admin, "select 1");
  S = (await as(admin, "select public.platform_create_school($1,$2,$3,'primary','Dar','Kin','0700','s@t.local','standard',14) s",
    [admin, `Sweep ${tag}`, `sweep-${tag}`])).rows[0].s;
  await root("select set_config('request.jwt.claim.sub','',true)");
  head = (await root("insert into auth.users (id,email) values ($1,$2) returning id", [randomUUID(), `t-head.${tag}@t.local`])).rows[0].id;
  acc = (await root("insert into auth.users (id,email) values ($1,$2) returning id", [randomUUID(), `t-acc.${tag}@t.local`])).rows[0].id;
  for (const [u, k] of [[head, "headmaster"], [acc, "accountant"]]) {
    const rid = (await q1("select id from public.roles where school_id=$1 and key=$2", [S, k])).id;
    const mid = (await q1("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, u])).id;
    await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mid, rid]);
  }
});
after(async () => { await c.query("rollback"); await c.end(); });

describe("S2-071 no silent financial mutations", () => {
  test("the application role cannot write these tables directly, except the ones it owns", async () => {
    const rows = (await root(
      `select table_name, string_agg(privilege_type, ',' order by privilege_type) privs
         from information_schema.role_table_grants
        where table_schema='public' and grantee='authenticated' and table_name = any($1)
        group by table_name`, [FINANCIAL_TABLES])).rows;
    const writable = rows.filter((r) => /INSERT|UPDATE|DELETE/.test(r.privs)).map((r) => r.table_name).sort();
    // Everything derived from money is read-only to the app and changes only through an RPC.
    // Expenses are the one exception: recording a request IS a direct insert, so the writer
    // cannot update or delete what they inserted (enforced by policy + trigger).
    assert.deepEqual(writable, ["discount_rules", "expense_categories", "expenses"],
      "only expense intake and fee master data are directly writable; anything else is a silent-mutation risk");
    const exp = rows.find((r) => r.table_name === "expenses");
    assert.equal(exp.privs, "INSERT,SELECT", "an expense may be created and read, never edited in place");
  });

  test("a headmaster cannot update, delete or approve money by hand", async () => {
    const probes = [
      "update public.payments set amount = 1",
      "update public.payment_allocations set amount = 1",
      "update public.receipts set receipt_number = 'HACK'",
      "update public.invoices set total_amount = 1",
      "update public.invoice_items set amount = 1",
      "update public.financial_periods set status = 'open'",
      "update public.unmatched_payments set status = 'dismissed'",
      "update public.gateway_orders set status = 'paid'",
      "delete from public.late_fee_applications",
      "delete from public.early_payment_applications",
      "delete from public.expenses",
    ];
    for (const sql of probes) {
      const r = await attempt(head, sql);
      assert.equal(r.ok, false, `must be refused: ${sql}`);
      assert.equal(r.code, "42501", `must be a permission refusal, not a silent 0-row update: ${sql}`);
    }
  });

  test("recording a payment is a permissioned RPC, never a table insert", async () => {
    const r = await attempt(acc,
      "insert into public.payments (school_id,student_id,amount,currency,method,received_on,idempotency_key) values ($1,gen_random_uuid(),1,'TZS','cash',current_date,$2)",
      [S, `key-${tag}`]);
    assert.equal(r.ok, false);
    assert.equal(r.code, "42501");
  });

  test("reversals, adjustments and voids are separated by role", async () => {
    const Z = "00000000-0000-0000-0000-000000000000";
    // the accountant takes money but may not reverse it
    const rev = await attempt(acc, "select public.reverse_payment($1,$2,$3,$4,$5)", [S, Z, "reversal", "trying it", null]);
    assert.equal(rev.code, "42501", "an accountant must not reverse a payment");
    // the headmaster approves refunds but does not adjust or void invoices
    assert.equal((await attempt(head, "select public.adjust_invoice($1,$2,$3,$4,$5,$6)", [S, Z, "discount", "debit", 100, "trying it"])).code, "42501");
    assert.equal((await attempt(head, "select public.void_invoice($1,$2,$3)", [S, Z, "testing it out"])).code, "42501");
    // a refund without a provider reference is refused before it can record anything
    const refund = await attempt(head, "select public.reverse_payment($1,$2,$3,$4,$5)", [S, Z, "refund", "testing refund", null]);
    assert.match(refund.msg ?? "", /provider refund reference/);
  });

  test("only approved expenses are spending, and the recorder cannot decide it", async () => {
    // A third person records, the headmaster decides: the headmaster holds approve_expense but
    // must still never be the person who recorded the spend.
    const admin = (await q1("select user_id from public.platform_admins limit 1")).user_id;
    const cat = (await q1("insert into public.expense_categories (school_id,name) values ($1,'Gen') returning id", [S])).id;
    const exp = (await q1(`insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on,status,recorded_by)
      values ($1,$2,'Sweep',1000,'TZS',public.school_today($1),'pending',$3) returning id`, [S, cat, admin])).id;
    const spend = async () => (await q1("select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved'", [S])).s;
    assert.equal(await spend(), "0", "a pending expense is not spend");

    // the accountant has no approving permission at all
    assert.equal((await attempt(acc, "select public.decide_expense($1,'approved','checked')", [exp])).code, "42501");

    // the headmaster approves someone else's expense, and only then does it count
    const out = await attempt(head, "select public.decide_expense($1,'approved','checked')", [exp]);
    assert.equal(out.ok, true, "a second person with approve_expense must be able to approve");
    assert.equal(await spend(), "1000.00");
    const audit = (await q1("select count(*)::int n from public.audit_logs where school_id=$1 and action='expense.approved'", [S])).n;
    assert.equal(audit, 1, "the approval must be in the audit log");
  });

  test("a self-recorded expense cannot be self-approved, even by the owner", async () => {
    const cat = (await q1("insert into public.expense_categories (school_id,name) values ($1,'Self') returning id", [S])).id;
    // headmaster records it themselves
    const exp = (await q1(`insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on,status,recorded_by)
      values ($1,$2,'Self recorded',500,'TZS',public.school_today($1),'pending',$3) returning id`, [S, cat, head])).id;
    const r = await attempt(head, "select public.decide_expense($1,'approved','checked')", [exp]);
    assert.equal(r.code, "42501");
    assert.match(r.msg, /recorded yourself/);
    assert.equal((await q1("select status from public.expenses where id=$1", [exp])).status, "pending",
      "a refused self-approval must leave nothing behind");
  });
});
