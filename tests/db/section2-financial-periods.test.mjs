// S2-056 Financial Periods + S2-058 accounting floor. Run: tsx --test tests/db/section2-financial-periods.test.mjs
//
// Every assertion here was measured against the defect first. Two of them exist because the
// first implementation of the gate looked correct while letting money through:
//   * the invoice gate watched issued_on only, but generate_invoices_v2 writes
//     issued_on = today and billing_period = the billed month -> a closed month was billed.
//   * the accounting-floor exemption for platform admins was unreachable (RLS filtered the
//     row, UPDATE affected 0 rows, no error), which would have made the floor a one-way door.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, year, cls, student, structure, invoice;

async function as(user, text, params = [], reason = null) {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    if (reason) await c.query("select set_config('app.money_backdate_reason', $1, true)", [reason]);
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
    await c.query("select set_config('app.money_backdate_reason', '', true)");
  }
}
let spn = 0;
const root = async (t, p = []) => {
  const sp = `r${++spn}`;
  await c.query(`savepoint ${sp}`);
  try { const r = await c.query(t, p); await c.query(`release savepoint ${sp}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${sp}`); throw e; }
};
const q1 = async (t, p) => (await root(t, p)).rows[0];
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};
const denied = (p, re) => assert.rejects(p, (e) => re.test(e.message));

const close = (user, y, m, reason = "month signed off") =>
  as(user, "select public.close_financial_period($1,$2,$3,$4)", [S, y, m, reason]);
const reopen = (user, y, m, reason = "correction approved") =>
  as(user, "select public.reopen_financial_period($1,$2,$3,$4)", [S, y, m, reason]);
const pay = (on, key, reason = "old entry from the ledger") =>
  as(U.owner, "select public.record_payment($1,$2,1000,'cash',null,$3::date,'P',$4,$5)",
    [S, student, on, key, invoice], reason);
const expense = (on, reason = "old entry from the ledger") =>
  as(U.owner, "insert into public.expenses (school_id,description,amount,incurred_on) values ($1,'Fuel',5000,$2::date) returning id",
    [S, on], reason);
const generate = (billingOn) =>
  as(U.owner, "select public.generate_invoices_v2($1,$2,null,null,null,1,30,$3::date) n", [S, structure, billingOn]);

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "acct", "head", "officer"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Periods ${tag}`, `per-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  await root("update public.school_settings set currency='TZS', auto_invoicing=false where school_id=$1", [S]);
  await root("update public.school_settings set auto_invoicing=false where school_id=$1", [S]);

  // accountant (close) and headmaster (reopen) — the separation the gate depends on
  const give = async (user, key) => {
    const mid = (await q1("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, user])).id;
    const rid = (await q1("select id from public.roles where school_id=$1 and key=$2", [S, key])).id;
    await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mid, rid]);
  };
  await give(U.acct, "accountant");
  await give(U.head, "headmaster");
  await give(U.officer, "academic_officer");

  year = (await q1("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).id;
  cls = (await q1("insert into public.classes (school_id,name,level_group,level_order) values ($1,'Std 1','primary',1) returning id", [S])).id;
  student = (await q1("insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Asha','Juma','female','2018-05-05') returning id", [S])).id;
  await root("insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)", [S, student, year, cls]);
  const cat = (await q1("insert into public.fee_categories (school_id,name) values ($1,'Tuition') returning id", [S])).id;
  structure = (await q1("insert into public.fee_structures (school_id,academic_year_id,name) values ($1,$2,'Standard') returning id", [S, year])).id;
  await root(`insert into public.fee_items (school_id,fee_structure_id,fee_category_id,amount,is_compulsory,billing_cycle,effective_from)
    values ($1,$2,$3,900000,true,'term','2020-01-01')`, [S, structure, cat]);
  invoice = (await q1("insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,currency,total_amount,issued_on,due_on,status) values ($1,$2,$3,$4,'TZS',1000000,current_date,current_date+30,'issued') returning id", [S, student, year, `P-${tag}`])).id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-058 the accounting start cannot be widened by the school", () => {
  test("the S2-054 floor derives from academic_years, which the school can edit", async () => {
    assert.equal((await q1("select public.school_accounting_start($1) d", [S])).d.toISOString().slice(0, 10), "2026-01-01");
    // money before the floor is refused (S2-054, still true)
    await denied(pay("2019-01-01", `w1${tag}`), /accounting begins/);
  });

  test("moving a start date earlier is refused, even with academics.manage", async () => {
    await denied(as(U.officer, "update public.academic_years set starts_on='2019-01-01' where school_id=$1", [S]),
      /accounting start cannot be moved earlier/);
    // the reason alone no longer opens the window: the floor never moved, so the same payment stays refused
    await denied(pay("2019-01-01", `w2${tag}`), /accounting begins/);
  });

  test("a brand-new past academic year is refused, and nothing was audited for the refusals", async () => {
    await denied(as(U.officer, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2018','2018-01-01','2018-12-31',false)", [S]),
      /cannot start before the school's accounting start/);
    assert.equal((await q1("select count(*)::int n from public.audit_logs where school_id=$1 and entity_type='academic_years' and action='update'", [S])).n, 0);
  });

  test("the legitimate directions still work: later year, rename, and narrowing", async () => {
    await as(U.officer, "insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2027','2027-01-01','2027-12-31',false)", [S]);
    await as(U.officer, "update public.academic_years set name='2026 (revised)' where school_id=$1 and name='2026'", [S]);
    await as(U.officer, "update public.academic_years set starts_on='2026-02-01' where school_id=$1 and name='2026 (revised)'", [S]);
    assert.equal((await q1("select public.school_accounting_start($1) d", [S])).d.toISOString().slice(0, 10), "2026-02-01");
    await denied(as(U.officer, "update public.academic_years set starts_on='2026-01-01' where school_id=$1 and name='2026 (revised)'", [S]),
      /cannot be moved earlier/);
  });

  test("a platform admin widens it through the audited function, not by editing the row", async () => {
    // a direct UPDATE is filtered by RLS: it affects zero rows and reports success, which is
    // exactly why an exemption inside the trigger would have been unreachable
    const direct = await as(U.platform, "update public.academic_years set starts_on='2025-01-01' where school_id=$1", [S]);
    assert.equal(direct.rowCount, 0);

    await denied(as(U.platform, "select public.platform_set_accounting_start($1,'2025-01-01','x')", [S]), /at least 5 characters/);
    await as(U.platform, "select public.platform_set_accounting_start($1,'2025-01-01','school onboarded in December, loading January takings')", [S]);
    assert.equal((await q1("select public.school_accounting_start($1) d", [S])).d.toISOString().slice(0, 10), "2025-01-01");
    const audit = await q1("select metadata from public.audit_logs where school_id=$1 and action='finance.accounting_start_widened' order by created_at desc limit 1", [S]);
    assert.equal(audit.metadata.to, "2025-01-01");
    assert.match(audit.metadata.reason, /loading January takings/);
    // and it only widens: narrowing through this door is refused
    await denied(as(U.platform, "select public.platform_set_accounting_start($1,'2026-01-01','tidy up please')", [S]), /already .* only widens/);
  });

  test("the widened floor is honoured: money between the old and new start is accepted with a reason", async () => {
    await as(U.owner, "select public.record_payment($1,$2,1000,'cash',null,$3::date,'P',$4,$5)",
      [S, student, "2025-06-01", `w3${tag}`, invoice], "June 2025 takings, entered from the cash book");
  });
});

describe("S2-056 a closed month admits no new money", () => {
  test("closing needs finance.manage_fees, and a future month is refused", async () => {
    await denied(close(U.owner, 2099, 1), /not ended yet/);
    // the headmaster may reopen a month but may not close one at all
    await denied(close(U.head, 2026, 3), /Permission denied/);
    await denied(close(U.owner, 2026, 3, "x"), /at least 5 characters/);
    await close(U.acct, 2026, 3);
    await denied(close(U.acct, 2026, 3), /already closed/);
  });

  test("payments and expenses dated inside the closed month are refused, with the date in the message", async () => {
    await denied(pay("2026-03-15", `c1${tag}`), /closed/);
    await denied(expense("2026-03-20"), /2026-03/);
  });

  test("an invoice may not be ISSUED in the closed month", async () => {
    await denied(as(U.owner, `insert into public.invoices (school_id,student_id,academic_year_id,invoice_number,currency,total_amount,issued_on,due_on,status)
      values ($1,$2,$3,$4,'TZS',10,'2026-03-05',current_date,'issued')`, [S, student, year, `C-${tag}`]),
      /permission denied|closed/);
  });

  test("a charge may not be BILLED FOR the closed month either (issued_on is today, billing_period is March)", async () => {
    // the defect: this returned n=1 and created an invoice with issued_on = today
    await denied(generate("2026-03-01"), /billing period 2026-03 is closed/);
  });

  test("open months are untouched, and a repeat run still dedupes", async () => {
    assert.equal((await generate("2026-05-01")).rows[0].n, 1);
    assert.equal((await generate("2026-05-01")).rows[0].n, 0);
    await as(U.owner, "select public.record_payment($1,$2,1000,'cash',null,$3::date,'P',$4,$5)",
      [S, student, "2026-05-15", `c2${tag}`, invoice], "recent takings");
  });

  test("a month with no row is open", async () => {
    assert.equal((await q1("select public.money_period_is_closed($1,'2026-07-01') s", [S]))?.s ?? "open", "open");
  });

  test("reopening needs finance.approve_refund; the accountant who closed it cannot reopen it", async () => {
    await denied(reopen(U.acct, 2026, 3), /approve_refund/);
    assert.equal((await q1("select status from public.financial_periods where school_id=$1 and period_year=2026 and period_month=3", [S])).status, "closed");
    await reopen(U.head, 2026, 3);
    await denied(reopen(U.head, 2026, 3), /not closed|already/i);
    await as(U.owner, "select public.record_payment($1,$2,1000,'cash',null,$3::date,'P',$4,$5)",
      [S, student, "2026-03-15", `c3${tag}`, invoice], "March payment that was held back");
  });

  test("the close and reopen are both on the trail, with reason and actor", async () => {
    const ev = (await root("select action, reason from public.financial_period_events where school_id=$1 order by created_at", [S])).rows;
    assert.deepEqual(ev.map((r) => r.action), ["close", "reopen"]);
    assert.match(ev[0].reason, /month signed off/);
    const actions = (await root("select distinct action from public.audit_logs where school_id=$1 and action like 'finance.period_%' order by action", [S])).rows.map((r) => r.action);
    assert.deepEqual(actions, ["finance.period_closed", "finance.period_reopened"]);
  });

  test("the app role cannot write the period table directly — only through the RPCs", async () => {
    await denied(as(U.owner, "insert into public.financial_periods (school_id,period_year,period_month,status,closed_by,closed_at,closed_reason) values ($1,2026,8,'closed',$2,now(),'sneaky')", [S, U.owner]),
      /permission denied|row-level security/);
    await denied(as(U.owner, "update public.financial_periods set status='open' where school_id=$1", [S]),
      /permission denied|row-level security/);
  });
});
