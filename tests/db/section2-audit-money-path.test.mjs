// S2-072: the four defects the guided adversarial audit found on the financial money path,
// each reproduced before the fix and pinned here so it cannot come back silently.
//
// Run: tsx --import ./tests/db/session-timezone.mjs --test tests/db/section2-audit-money-path.test.mjs
//
// Measured before the fixes (all as the role a browser session becomes):
//   F1 pending 75,000 dated in month M, accountant closes M, headmaster approves
//      -> that month's approved spend 0 -> 75,000.00 AFTER the close was signed off
//   F2 webhook parks a charge with evidence_status='unverified'; owner marks refund_required,
//      owner completes the refund -> 20,000.00 refunded on money never credited or verified
//   F3 financeOverview.expenses_month filtered status='recorded', which S2-069 removed
//      -> the dashboard reported 0 spend with a 125,000.00 approved expense in the books
//   F4 the UI rendered a Void button for approved expenses; void_expense / decide_expense
//      answered 55000, a direct UPDATE answered 42501 -> a mis-approved expense was permanent
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let S, sp = 0;

const root = async (t, p = []) => {
  const s = `r${++sp}`; await c.query(`savepoint ${s}`);
  try { const r = await c.query(t, p); await c.query(`release savepoint ${s}`); return r; }
  catch (e) { await c.query(`rollback to savepoint ${s}`); throw e; }
};
const q1 = async (t, p = []) => (await root(t, p)).rows[0];
const as = async (u, t, p = []) => {
  const s = `a${++sp}`; await c.query(`savepoint ${s}`); let failed = false;
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [u]);
    const r = await c.query(t, p); await c.query(`release savepoint ${s}`); return r;
  } catch (e) { failed = true; await c.query(`rollback to savepoint ${s}`); throw e; }
  finally { if (!failed) await c.query("reset role"); await c.query("select set_config('request.jwt.claim.sub','',true)"); }
};
const attempt = async (u, t, p = []) => {
  try { const r = await as(u, t, p); return { ok: true, r }; }
  catch (e) { return { ok: false, code: e.code, msg: e.message }; }
};
const newUser = async (n) => {
  const u = randomUUID();
  await root("insert into auth.users (id,email) values ($1,$2)", [u, `${n}.${tag}@test.local`]);
  return u;
};
const join = async (u, key) => {
  const mid = (await q1("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, u])).id;
  const rid = (await q1("select id from public.roles where school_id=$1 and key=$2", [S, key])).id;
  await root("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mid, rid]);
};
let catId, prevMonthStart, currentMonthStart;

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner", "head", "acct", "teacher"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,'primary','Dar','Kin','0700','a@t.local','standard',14) s",
    [U.platform, `Audit ${tag}`, `audit-${tag}`])).rows[0].s;
  for (const [u, k] of [[U.owner, "school_owner"], [U.head, "headmaster"], [U.acct, "accountant"], [U.teacher, "teacher"]]) await join(u, k);
  catId = (await q1("insert into public.expense_categories (school_id,name) values ($1,'Gen') returning id", [S])).id;
  currentMonthStart = (await q1("select date_trunc('month', public.school_today($1))::date::text d", [S])).d;
  prevMonthStart = (await q1("select (date_trunc('month', public.school_today($1)) - interval '1 month')::date::text d", [S])).d;
  // The lower bound of accounting is the school's earliest academic year, so the closed month
  // must be inside one for a fixture to be recorded there legitimately.
  await root("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'prev',$2::date,(($2::date + interval '1 month - 1 day')::date),false)",
    [S, prevMonthStart]);
});
after(async () => { await c.query("rollback"); await c.end(); });

const mkExpenseAt = async (recordedBy, amount, day) => {
  // S2-055: money dated before today must be explained; a fixture says why, like an operator.
  await root("select set_config('app.money_backdate_reason','audit fixture, entered late', true)");
  const id = (await q1(
    `insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on,status,recorded_by)
     values ($1,$2,'audit fixture',$3,'TZS',$4::date,'pending',$5) returning id`,
    [S, catId, amount, day, recordedBy])).id;
  await root("select set_config('app.money_backdate_reason','', true)");
  return id;
};

describe("S2-072 F1 a closed month does not accept expense decisions", () => {
  test("approving a pending expense dated in a closed month is refused and changes nothing", async () => {
    await root("select set_config('app.money_backdate_reason','receipt arrived late', true)");
    const exp = await mkExpenseAt(U.acct, 75000, prevMonthStart);
    await root("select set_config('app.money_backdate_reason','', true)");
    const spend = async () => (await q1(
      "select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved' and date_trunc('month',incurred_on)=date_trunc('month',$2::date)",
      [S, prevMonthStart])).s;
    assert.equal(await spend(), "0");

    // the accountant records money, so they may close the month (finance.manage_fees)
    const [y, m] = [Number(prevMonthStart.slice(0, 4)), Number(prevMonthStart.slice(5, 7))];
    assert.equal((await attempt(U.acct, "select public.close_financial_period($1,$2,$3,'month over')", [S, y, m])).ok, true);

    const r = await attempt(U.head, "select public.decide_expense($1,'approved','checked the receipt')", [exp]);
    assert.equal(r.ok, false, "a closed month must not accept an approval");
    assert.equal(r.code, "22023");
    assert.match(r.msg, /closed/);
    assert.equal(await spend(), "0", "the signed-off figure for the month must not move");
    assert.equal((await q1("select status from public.expenses where id=$1", [exp])).status, "pending");

    // rejecting is a decision too: it needs the same reopen
    const rej = await attempt(U.head, "select public.decide_expense($1,'rejected','not a real supplier')", [exp]);
    assert.equal(rej.code, "22023");

    // and the month still cannot receive new spend, which was already true
    const ins = await attempt(U.acct, "insert into public.expenses (school_id,category_id,description,amount,currency,incurred_on) values ($1,$2,'late',$3,'TZS',$4::date) returning id",
      [S, catId, 1000, prevMonthStart]);
    assert.equal(ins.code, "22023");

    // reopening restores the decision path -- the gate is the period, not the person
    assert.equal((await attempt(U.owner, "select public.reopen_financial_period($1,$2,$3,'approval was queued')", [S, y, m])).ok, true);
    assert.equal((await attempt(U.head, "select public.decide_expense($1,'approved','checked the receipt')", [exp])).ok, true);
    assert.equal(await spend(), "75000.00", "after the reopen the approval counts, and the figure moves once");
  });
});

describe("S2-072 F2 a refund needs provider-confirmed evidence", () => {
  const parkUnverified = async () => {
    const order = `audit-${tag}-${randomUUID().slice(0, 6)}`;
    await c.query("set local role settlement_service");
    try {
      return (await root("select public.record_unmatched_payment_evidence('school_fee',$1,$2,null,20000,'TZS',null,null,null,null,'amount_mismatch','closed') r",
        [S, order])).rows[0].r;
    } finally { await c.query("reset role"); }
  };

  test("the queue row is unverified and has no provider amount", async () => {
    const id = await parkUnverified();
    const row = await q1("select status, evidence_status, provider_amount from public.unmatched_payments where id=$1", [id]);
    assert.deepEqual([row.status, row.evidence_status, row.provider_amount], ["pending_review", "unverified", null]);
  });

  test("marking an unverified charge refund_required is refused", async () => {
    const id = await parkUnverified();
    const r = await attempt(U.owner, "select public.resolve_unmatched_payment($1,'refund_required','parent asked for it back')", [id]);
    assert.equal(r.ok, false, "a refund of an unverified charge must not be requestable");
    assert.equal(r.code, "22023");
    assert.match(r.msg, /not verified/);
    assert.equal((await q1("select status from public.unmatched_payments where id=$1", [id])).status, "pending_review");
  });

  test("completing a refund on an unverified charge is refused at the last door", async () => {
    const id = await parkUnverified();
    // Force the state a row could reach before this rule existed: proof the second gate holds
    // even when the first one is bypassed.
    await root("update public.unmatched_payments set status='refund_required', resolved_at=now() where id=$1", [id]);
    const r = await attempt(U.owner, "select public.complete_unmatched_refund($1,'MPESA-XX-771','refunded to the parent')", [id]);
    assert.equal(r.ok, false);
    assert.equal(r.code, "22023");
    assert.match(r.msg, /not verified/);
    const row = await q1("select refund_reference, refunded_at, refunded_amount from public.unmatched_payments where id=$1", [id]);
    assert.deepEqual([row.refund_reference, row.refunded_at, row.refunded_amount], [null, null, null],
      "no refund may be recorded on unconfirmed evidence");
  });

  test("a provider-confirmed charge still refunds, so the fix did not break the real path", async () => {
    const order = `audit-ok-${tag}-${randomUUID().slice(0, 6)}`;
    await c.query("set local role settlement_service");
    const id = (await root("select public.record_unmatched_payment_evidence('school_fee',$1,$2,null,20000,'TZS',20000,'TZS','TXN-1','REF-1','amount_mismatch','closed') r",
      [S, order])).rows[0].r;
    await c.query("reset role");
    assert.equal((await q1("select evidence_status from public.unmatched_payments where id=$1", [id])).evidence_status, "provider_confirmed");
    assert.equal((await attempt(U.owner, "select public.resolve_unmatched_payment($1,'refund_required','parent asked for it back')", [id])).ok, true);
    const done = await as(U.owner, "select public.complete_unmatched_refund($1,'MPESA-REF-99','parent collected cash') r", [id]);
    assert.equal(done.rows[0].r.refunded, true);
    assert.equal((await q1("select refunded_amount::text a from public.unmatched_payments where id=$1", [id])).a, "20000.00");
  });

  test("the refund form is not rendered for an unverified charge", async () => {
    const page = await readFile("src/app/(app)/finance/unmatched-payments/[id]/page.tsx", "utf8");
    const form = page.slice(page.indexOf('item.status==="refund_required"'), page.indexOf("Confirm refund completed") + 30);
    assert.match(form, /confirmed&&/, "the completion form must be gated on provider-confirmed evidence");
  });
});

describe("S2-072 F3 the dashboard counts approved expenses", () => {
  test("the overview query reads 'approved', not the removed 'recorded' status", async () => {
    const dal = await readFile("src/dal/finance.ts", "utf8");
    const overview = dal.slice(dal.indexOf("const exp = await one"), dal.indexOf("const monthly = await rows"));
    assert.ok(overview.includes("status = 'approved'"), "the dashboard must count approved spend");
    assert.ok(!overview.includes("status = 'recorded'"), "'recorded' no longer exists as a status");
    assert.ok(!dal.includes("status = 'recorded'"), "no query in the money DAL may filter a status that cannot exist");
  });

  test("an approved expense in the current month is what that query returns", async () => {
    const before = (await q1(
      "select coalesce(sum(amount), 0)::text as n from public.expenses where school_id = $1 and status = 'approved' and date_trunc('month', incurred_on) = date_trunc('month', $2::date)",
      [S, currentMonthStart])).n;
    const exp = await mkExpenseAt(U.acct, 125000, currentMonthStart);
    const approved = await attempt(U.head, "select public.decide_expense($1,'approved','paid')", [exp]);
    assert.equal(approved.ok, true, "the fixture must actually be approved");
    const after = (await q1(
      "select coalesce(sum(amount), 0)::text as n from public.expenses where school_id = $1 and status = 'approved' and date_trunc('month', incurred_on) = date_trunc('month', $2::date)",
      [S, currentMonthStart])).n;
    assert.equal(Number(after) - Number(before), 125000, "approved spend must move the dashboard figure");
    // the old predicate is the regression: it matches nothing at all any more
    const recorded = (await q1(
      "select coalesce(sum(amount), 0)::text as n from public.expenses where school_id = $1 and status = 'recorded'", [S])).n;
    assert.equal(recorded, "0", "'recorded' can never match a row after S2-069");
  });
});

describe("S2-072 F4 an approved expense can be corrected, once, by the owner", () => {
  test("a mis-approved expense is voided with a reason, and the spend comes out", async () => {
    const exp = await mkExpenseAt(U.acct, 90000, currentMonthStart);
    assert.equal((await attempt(U.head, "select public.decide_expense($1,'approved','looked fine')", [exp])).ok, true);
    const spend = async () => (await q1("select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved' and id=$2", [S, exp])).s;
    assert.equal(await spend(), "90000.00");

    // a reason is mandatory
    const noReason = await attempt(U.owner, "select public.void_approved_expense($1,'')", [exp]);
    assert.equal(noReason.code, "22023");

    // nobody without the correction permission may do it -- not the approver, not the recorder
    assert.equal((await attempt(U.head, "select public.void_approved_expense($1,'duplicate entry, typed twice')", [exp])).code, "42501");
    assert.equal((await attempt(U.acct, "select public.void_approved_expense($1,'duplicate entry, typed twice')", [exp])).code, "42501");

    // the owner corrects it
    const out = await attempt(U.owner, "select public.void_approved_expense($1,'duplicate entry, typed twice')", [exp]);
    assert.equal(out.ok, true, "the owner must be able to correct a mis-approved expense");
    assert.equal((await q1("select status, voided_by is not null b, voided_at is not null t, void_reason r from public.expenses where id=$1", [exp]))
      .status, "voided");
    const row = await q1("select voided_by is not null b, voided_at is not null t, void_reason r from public.expenses where id=$1", [exp]);
    assert.deepEqual([row.b, row.t, row.r], [true, true, "duplicate entry, typed twice"], "a correction carries who, when and why");
    assert.equal(Number(await spend()), 0, "voided spend is no longer spending");

    const audit = await q1("select metadata from public.audit_logs where school_id=$1 and action='expense.voided_after_approval' order by created_at desc limit 1", [S]);
    assert.equal(audit.metadata.approved_by, U.head, "the trail names who approved it");
    assert.equal(audit.metadata.voided_by, U.owner, "and who corrected it");
    assert.equal(audit.metadata.reason, "duplicate entry, typed twice");
  });

  test("a correction cannot be repeated or undone", async () => {
    const exp = await mkExpenseAt(U.acct, 5000, currentMonthStart);
    await attempt(U.head, "select public.decide_expense($1,'approved','fine')", [exp]);
    await attempt(U.owner, "select public.void_approved_expense($1,'recorded twice by mistake')", [exp]);
    const again = await attempt(U.owner, "select public.void_approved_expense($1,'trying again')", [exp]);
    assert.equal(again.code, "55000");
    assert.match(again.msg, /approved expense/);
  });

  test("the recorder still cannot void their own approved expense", async () => {
    const own = await mkExpenseAt(U.owner, 1000, currentMonthStart);
    // the owner recorded it, so the owner cannot approve it either -- use root to reach 'approved'
    await root("update public.expenses set status='approved', approved_by=$2, approved_at=now() where id=$1", [own, U.head]);
    const r = await attempt(U.owner, "select public.void_approved_expense($1,'erasing my own spending')", [own]);
    assert.equal(r.code, "42501");
    assert.match(r.msg, /recorded yourself/);
  });

  test("a correction is refused in a closed month, and the direct UPDATE path stays shut", async () => {
    // A closed month is the only place this can be probed: close_financial_period refuses a
    // period that has not ended, so the fixture uses the previous month and reopens it.
    const exp = await mkExpenseAt(U.acct, 2000, prevMonthStart);
    assert.equal((await attempt(U.head, "select public.decide_expense($1,'approved','fine')", [exp])).ok, true);
    const [y, m] = [Number(prevMonthStart.slice(0, 4)), Number(prevMonthStart.slice(5, 7))];
    assert.equal((await attempt(U.acct, "select public.close_financial_period($1,$2,$3,'closing now')", [S, y, m])).ok, true);

    const r = await attempt(U.owner, "select public.void_approved_expense($1,'remove this spend')", [exp]);
    assert.equal(r.code, "22023");
    assert.match(r.msg, /closed/);
    assert.equal((await q1("select status from public.expenses where id=$1", [exp])).status, "approved",
      "a refused correction must leave the approved expense approved");

    // the trigger refuses a hand-written transition even for a role holding the permission
    const direct = await attempt(U.owner, "update public.expenses set status='voided', void_reason='by hand' where id=$1", [exp]);
    assert.equal(direct.code, "42501");

    assert.equal((await attempt(U.owner, "select public.reopen_financial_period($1,$2,$3,'correction needed')", [S, y, m])).ok, true);
    assert.equal((await attempt(U.owner, "select public.void_approved_expense($1,'remove this spend')", [exp])).ok, true);
  });

  test("the Void button calls the correction RPC, not the pending-only decision", async () => {
    const page = await readFile("src/app/(app)/finance/expenses/page.tsx", "utf8");
    const block = page.slice(page.indexOf('e.status === "approved"'));
    assert.match(block.slice(0, 600), /voidApprovedExpenseAction/, "the approved row must call the correction action");
    assert.ok(!/decideExpenseAction[^]*decision" value="voided/.test(page), "the dead pending-only void must be gone");
    const actions = await readFile("src/app/(app)/finance/actions.ts", "utf8");
    assert.match(actions, /void_approved_expense\(\$1,\$2\)/, "the action must call the new RPC");
    assert.match(actions, /requireSchool\("finance\.void_approved_expense"\)/);
  });

  test("only the owner role holds the correction permission in a provisioned school", async () => {
    const holders = (await root(`select r.key from public.role_permissions rp
      join public.roles r on r.id = rp.role_id and r.school_id = rp.school_id
      join public.permissions p on p.id = rp.permission_id
      where r.school_id = $1 and p.key = 'finance.void_approved_expense' order by r.key`, [S])).rows.map((r) => r.key);
    assert.deepEqual(holders, ["school_owner"], "the approver and the recorder must not also be able to erase");
  });
});
