// Cycle R4 adversarial regressions. Every test below reproduced a real defect
// against the pre-fix schema (see the comment above each test for the observed
// pre-fix behaviour) and must keep passing afterwards.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, test} from "node:test";
import {createHash, randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = Object.fromEntries(
  ["platform", "owner", "cashier", "accountant", "parent", "stranger", "desk"].map((x) => [x, uid()]),
);
let A, parentRole, accountantRole, student, guardian, year, campus, tuitions;

async function as(role, user, sql, params = []) {
  await c.query("savepoint cycle_r4");
  try {
    await c.query(`set local role ${role}`);
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint cycle_r4");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint cycle_r4");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const root = (sql, params) => c.query(sql, params);

/** Build a one_time fee structure + invoice for the shared student. */
async function invoiceFor(amount, name) {
  const cat = (await auth(U.owner,
    "insert into public.fee_categories(school_id,name) values($1,$2) returning id", [A, name])).rows[0].id;
  const fs = (await auth(U.owner,
    `insert into public.fee_structures(school_id,academic_year_id,name,currency)
     values($1,$2,$3,'TZS') returning id`, [A, year, name])).rows[0].id;
  await auth(U.owner,
    "insert into public.fee_items(school_id,fee_structure_id,fee_category_id,amount,billing_cycle) values($1,$2,$3,$4,'one_time')",
    [A, fs, cat, amount]);
  await auth(U.owner, "select public.generate_invoices($1,$2,null,$3,current_date)", [A, fs, student]);
  const inv = (await root(
    "select id from public.invoices where school_id=$1 and student_id=$2 and fee_structure_id=$3",
    [A, student, fs])).rows[0];
  return inv.id;
}
const balanceOf = async (invoice) =>
  (await root("select balance::text as b, paid_amount::text as p from public.invoice_balances where invoice_id=$1", [invoice])).rows[0];

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const [name, id] of Object.entries(U)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@r4.test`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.owner, `Cycle R4 ${tag}`, `r4-${tag}`, "primary"])).rows[0].id;

  const roles = (await root("select key,id from public.roles where school_id=$1", [A])).rows;
  parentRole = roles.find((r) => r.key === "parent").id;
  accountantRole = roles.find((r) => r.key === "accountant").id;

  // A cashier: may record payments and look at finance, nothing else. This is the
  // least-privileged role that could mint a self-verified payment before the fix.
  const cashier = (await auth(U.owner,
    "insert into public.roles(school_id,key,name,is_system) values($1,'cashier','Cashier',false) returning id", [A])).rows[0].id;
  await auth(U.owner,
    `insert into public.role_permissions(school_id,role_id,permission_id)
     select $1,$2,id from public.permissions where key in ('finance.record_payment','finance.view','students.view')`,
    [A, cashier]);
  // Front desk: may manage guardians (and therefore mint guardian invitations).
  const desk = (await auth(U.owner,
    "insert into public.roles(school_id,key,name,is_system) values($1,'frontdesk','Front desk',false) returning id", [A])).rows[0].id;
  await auth(U.owner,
    `insert into public.role_permissions(school_id,role_id,permission_id)
     select $1,$2,id from public.permissions where key='guardians.manage'`, [A, desk]);

  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `cashier.${tag}@r4.test`, cashier]);
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `accountant.${tag}@r4.test`, accountantRole]);
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `parent.${tag}@r4.test`, parentRole]);
  await auth(U.owner, "select public.add_school_member($1,$2,$3)", [A, `desk.${tag}@r4.test`, desk]);

  year = (await auth(U.owner,
    "insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'Year 2025','2025-01-01','2025-12-31',true) returning id", [A])).rows[0].id;
  campus = (await root("select id from public.campuses where school_id=$1 limit 1", [A])).rows[0].id;
  const cls = (await auth(U.owner,
    "insert into public.classes(school_id,campus_id,name,level_group,level_order) values($1,$2,'C1','primary',1) returning id", [A, campus])).rows[0].id;
  student = (await auth(U.owner,
    `insert into public.students(school_id,first_name,last_name,gender,date_of_birth)
     values($1,'Cycle','R4','female','2016-04-04') returning id`, [A])).rows[0].id;
  await auth(U.owner,
    "insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,status) values($1,$2,$3,$4,'enrolled')",
    [A, student, year, cls]);
  guardian = (await auth(U.owner,
    `insert into public.guardians(school_id,full_name,phone,email,user_id)
     values($1,'Cycle R4 Parent','+255700000040',$2,$3) returning id`, [A, `parent.${tag}@r4.test`, U.parent])).rows[0].id;
  await auth(U.owner,
    "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'mother')",
    [A, student, guardian]);

  // Gateway plumbing (needed to prove the legitimate settlement path still works).
  // Credentials are generated per run and never stored in the repository, so a
  // credential scanner sees a test fixture rather than a usable-looking secret.
  await root("insert into public.system_settings(key,value) values('online_payments_enabled','on') on conflict (key) do update set value='on'");
  const fakeKey = () => `test-only-${randomUUID()}`;
  await auth(U.owner,
    `insert into public.payment_gateways(school_id,provider,base_url,vendor_id,api_key,api_secret,webhook_secret,is_active)
     values($1,'azampay','https://gateway.test',$2,$3,$4,$5,true)`,
    [A, `vendor-${tag}`, fakeKey(), fakeKey(), fakeKey()]);
  tuitions = await invoiceFor(100000, "Tuition R4");
});
after(async () => { await c.query("rollback"); await c.end(); });

// ---------------------------------------------------------------------------
// S1-014. Before the fix: record_payment(..., 'gwo:forged-order-123') inserted
// payment_verifications {verified_by = the recorder, note 'Confirmed by the
// payment gateway'} although no gateway order ever existed, so the payment
// screens showed it as verified and maker–checker was bypassed.
test("a client-supplied gateway key cannot forge payment verification", async () => {
  const inv = await invoiceFor(20000, "Forgery R4");
  await assert.rejects(
    auth(U.cashier,
      `select public.record_payment($1,$2,20000,'mobile_money','MP7Q2K9LZX',current_date,'Payer','gwo:forged-order-123')`,
      [A, student]),
    /Unknown gateway settlement/,
  );
  assert.equal(
    (await root("select count(*)::int n from public.payments where school_id=$1 and idempotency_key like 'gwo:%'", [A])).rows[0].n,
    0, "no payment may be stored under a made-up gateway key");
  assert.equal(
    (await root("select count(*)::int n from public.payment_verifications where school_id=$1", [A])).rows[0].n,
    0, "no verification may be forged");
  assert.equal((await balanceOf(inv)).b, "20000.00", "the invoice is untouched");

  // The genuine path still verifies: worker issues the token, app settles.
  const order = (await auth(U.cashier,
    "select public.create_gateway_order($1,$2,$3,20000,'Payer','+255700000041','p@r4.test') r",
    [A, student, inv])).rows[0].r;
  const token = (await as("settlement_service", null,
    "select public.issue_settlement_token($1,$2,$3,$4,$5,$6,'school_fee') t",
    [A, order.order_id, 20000, "TZS", "MP7Q2K9LZX", "REF7Q2K9LZX"])).rows[0].t;
  const settled = (await auth(U.cashier, "select public.settle_verified_gateway_order($1) r", [token])).rows[0].r;
  assert.equal(settled.status, "paid");
  const verification = (await root(
    `select v.verified_by, v.note from public.payment_verifications v
     join public.payments p on p.id = v.payment_id
     where p.school_id=$1 and p.idempotency_key=$2`, [A, `gwo:${order.order_id}`])).rows;
  assert.equal(verification.length, 1);
  assert.equal(verification[0].note, "Confirmed by the payment gateway");
  assert.equal(
    (await root("select verified_payment_id is not null spent from public.settlement_verifications where order_id=$1", [order.order_id])).rows[0].spent,
    true, "the settlement token is spent");
  await assert.rejects(
    auth(U.cashier, "select public.settle_verified_gateway_order($1) r", [token]),
    /Invalid or expired settlement token/, "a spent token cannot settle twice");
  assert.equal((await balanceOf(inv)).b, "0.00");
});

// ---------------------------------------------------------------------------
// S1-015. Before the fix: after a payment was refunded (status 'reversed') the
// confirmed-payment guard no longer matched, so void_invoice() voided an invoice
// whose refunded allocation still pointed at it — the school's ledger forgave
// the debt while the receipt and refund stayed. An invoice that still had an
// installment plan could also be voided, leaving the plan asking for money.
test("void_invoice refuses invoices with payment history or an open plan", async () => {
  const inv = await invoiceFor(40000, "Void R4");
  const payment = (await auth(U.owner,
    `select public.record_payment($1,$2,40000,'cash','',current_date,'Payer',$3,$4) id`,
    [A, student, `void-r4-${tag}`, inv])).rows[0].id;
  await assert.rejects(auth(U.owner, "select public.void_invoice($1,$2,'void live payment')", [A, inv]),
    /payment history/, "a live payment blocks voiding");

  await auth(U.owner, "select public.reverse_payment($1,$2,'refund','parent refunded in full','TEST-RF-0001')", [A, payment]);
  assert.equal((await root("select status from public.payments where id=$1", [payment])).rows[0].status, "reversed");
  assert.equal((await root("select count(*)::int n from public.payment_allocations where payment_id=$1", [payment])).rows[0].n, 1,
    "precondition: the refunded allocation still exists");
  await assert.rejects(auth(U.owner, "select public.void_invoice($1,$2,'void after refund')", [A, inv]),
    /payment history/, "a refunded payment still blocks voiding");
  assert.equal((await root("select status from public.invoices where id=$1", [inv])).rows[0].status, "issued");

  // A plan blocks voiding until it is cancelled.
  const planned = await invoiceFor(60000, "Void Plan R4");
  await auth(U.owner, "select public.create_installment_plan($1,$2,3,current_date,30)", [A, planned]);
  await assert.rejects(auth(U.owner, "select public.void_invoice($1,$2,'void planned invoice')", [A, planned]),
    /Cancel the installment plan/);
  await auth(U.owner, "select public.cancel_installment_plan($1,$2)", [A, planned]);
  await auth(U.owner, "select public.void_invoice($1,$2,'no money moved, duplicate invoice')", [A, planned]);
  assert.equal((await root("select status from public.invoices where id=$1", [planned])).rows[0].status, "void");
});

// ---------------------------------------------------------------------------
// S1-019. Before the fix: three penalties of 100000 each were accepted on a
// 100000 invoice (balance 350000), and an invoice with a 50000 payment could
// cancel its 2-installment plan and rebuild it as 3 installments that ignored
// the money already received.
test("manual penalties are bounded and an installment plan freezes once paid", async () => {
  const inv = await invoiceFor(100000, "Penalty R4");
  await assert.rejects(
    auth(U.owner, "select public.adjust_invoice($1,$2,'penalty','increase',100000,'Late fee A')", [A, inv]),
    /exceed the cap/);
  await auth(U.owner, "select public.adjust_invoice($1,$2,'penalty','increase',20000,'Late fee A')", [A, inv]);
  await assert.rejects(
    auth(U.owner, "select public.adjust_invoice($1,$2,'penalty','increase',20000,'Late fee A')", [A, inv]),
    /already recorded on this invoice today/, "the same reason cannot be stacked");
  await assert.rejects(
    auth(U.owner, "select public.adjust_invoice($1,$2,'penalty','increase',40000,'Late fee B')", [A, inv]),
    /exceed the cap/, "the cap counts every manual penalty on the invoice");
  assert.equal((await balanceOf(inv)).b, "120000.00");

  // Plan sizing and freezing on a clean invoice.
  const planned = await invoiceFor(90000, "Plan Freeze R4");
  assert.equal((await auth(U.owner, "select public.create_installment_plan($1,$2,2,current_date,30)", [A, planned])).rows[0].create_installment_plan, 2);
  await auth(U.owner,
    `select public.record_payment($1,$2,45000,'cash','',current_date,'Payer',$3,$4)`,
    [A, student, `plan-r4-${tag}`, planned]);
  await assert.rejects(auth(U.owner, "select public.cancel_installment_plan($1,$2)", [A, planned]),
    /frozen/, "a paid plan cannot be cancelled");
  await assert.rejects(auth(U.owner, "select public.create_installment_plan($1,$2,3,current_date,30)", [A, planned]),
    /already has an installment plan/);
  assert.equal((await root("select count(*)::int n from public.installment_schedules where invoice_id=$1", [planned])).rows[0].n, 2,
    "the schedule still describes the money the family agreed to");
});

// ---------------------------------------------------------------------------
// S1-016. Before the fix: any member could rewrite any ticket of the school
// (the update policy only required is_school_member), so a parent could replace
// the owner's report body, raise its priority and mark it resolved.
test("members cannot rewrite or close another member's support ticket", async () => {
  const ownerTicket = (await auth(U.owner,
    `insert into public.support_tickets(school_id,subject,body,category) values($1,'Owner ticket','Original body from the school owner','other') returning id`,
    [A])).rows[0].id;
  const parentTicket = (await auth(U.parent,
    `insert into public.support_tickets(school_id,subject,body,category) values($1,'Parent ticket','Body written by the parent account','other') returning id`,
    [A])).rows[0].id;

  assert.equal((await auth(U.parent,
      `update public.support_tickets set body='Rewritten: refund to my number', priority='high', status='resolved'
       where id=$1`, [ownerTicket])).rowCount, 0);
  const untouched = (await root("select body,priority,status from public.support_tickets where id=$1", [ownerTicket])).rows[0];
  assert.deepEqual(untouched, {body: "Original body from the school owner", priority: "normal", status: "open"});

  assert.equal((await auth(U.parent, "update public.support_tickets set status='closed' where id=$1", [parentTicket])).rowCount, 1);
  assert.equal((await auth(U.parent, "update public.support_tickets set status='closed' where id=$1", [ownerTicket])).rowCount, 0);
  assert.equal((await auth(U.owner, "update public.support_tickets set status='in_progress' where id=$1", [ownerTicket])).rowCount, 1);
  assert.equal((await auth(U.platform, "update public.support_tickets set status='resolved' where id=$1", [ownerTicket])).rowCount, 1,
    "platform review keeps working");

  const canEdit = (await auth(U.parent,
    "select public.can_edit_support_ticket($1,$2) own, public.can_edit_support_ticket($1,$3) other",
    [A, parentTicket, ownerTicket])).rows[0];
  assert.deepEqual(canEdit, {own: true, other: false});
});

// ---------------------------------------------------------------------------
// S1-017. Before the fix: check_school_subscription() — called on every page
// load by src/lib/context.ts — wrote status='past_due' for any tenant member,
// and 'past_due' is a blocking state in src/lib/platform.ts.
test("subscription state can only be advanced by the platform, never by a tenant", async () => {
  await root("update public.school_subscriptions set status='active', renews_on=current_date-30 where school_id=$1", [A]);
  assert.equal((await auth(U.parent, "select public.check_school_subscription($1) s", [A])).rows[0].s, "past_due",
    "the read path still reports the lapse");
  assert.equal((await root("select status from public.school_subscriptions where school_id=$1", [A])).rows[0].status, "active",
    "reading must not mutate billing state");
  await assert.rejects(auth(U.parent, "select public.mark_lapsed_subscriptions_past_due()"), /permission denied|Platform administrator/);
  await assert.rejects(auth(U.owner, "select public.mark_lapsed_subscriptions_past_due()"), /permission denied|Platform administrator/);
  // The scheduled sweep is restricted to the worker role (the cron route runs
  // with the platform automation identity); a tenant connection cannot execute it.
  assert.deepEqual((await root(
    `select has_function_privilege('authenticated','public.mark_lapsed_subscriptions_past_due(date)','EXECUTE') as a,
            has_function_privilege('maintenance_service','public.mark_lapsed_subscriptions_past_due(date)','EXECUTE') as w`)).rows[0],
    {a: false, w: true});
  assert.equal((await root("select count(*)::int n from public.platform_admins where user_id='00000000-0000-4000-8000-000000000102'")).rows[0].n, 1,
    "the automation actor the cron assumes is a platform administrator");
  assert.equal((await root(
    `select count(*)::int n from public.school_subscriptions
      where school_id=$1 and status='active' and renews_on is not null and renews_on < current_date - 7`, [A])).rows[0].n, 1,
    "the rule the sweep persists sees this school as lapsed");
  await root("update public.school_subscriptions set status='active', renews_on=current_date+30 where school_id=$1", [A]);
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// S1-018a. Before the fix: an owner could attach ANY existing account (e.g. a
// stranger's) to a guardian record by typing the address, and that stranger
// immediately read the child's record. Being a school member is not consent.
test("a portal account can only be linked with the account holder's consent", async () => {
  await assert.rejects(
    auth(U.owner, "select public.link_portal_account($1,'guardian',$2,$3)", [A, guardian, `stranger.${tag}@r4.test`]),
    /has not claimed a portal invitation/);
  assert.equal((await root("select user_id from public.guardians where id=$1", [guardian])).rows[0].user_id, U.parent,
    "the guardian record keeps the account the school had already verified");
  assert.equal((await auth(U.stranger, "select count(*)::int n from public.students where id=$1", [student])).rows[0].n, 0,
    "the stranger cannot read the child");

  // A colleague who is a member of the school is NOT consent either: the desk
  // account holds guardians.manage yet still cannot claim a second family's child.
  await assert.rejects(
    auth(U.owner, "select public.link_portal_account($1,'guardian',$2,$3)", [A, guardian, `desk.${tag}@r4.test`]),
    /has not claimed a portal invitation/);

  // The documented flow works: staff invite, the account holder claims, then the
  // link is legitimate and the parent reads only their own child.
  const invited = (await auth(U.owner,
    `insert into public.guardians(school_id,full_name,phone,email) values($1,'Second Parent R4','+255700000042',$2) returning id`,
    [A, `desk.${tag}@r4.test`])).rows[0].id;
  await auth(U.owner,
    "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'father')",
    [A, student, invited]);
  const token = `gi_${"c0ffee".repeat(8)}`;
  const hash = createHash("sha256").update(token).digest("hex");
  await auth(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [invited, student, hash]);
  await auth(U.desk, "select public.claim_guardian_invitation($1) r", [hash]);
  assert.equal((await root("select user_id from public.guardians where id=$1", [invited])).rows[0].user_id, U.desk);
  assert.equal((await auth(U.desk, "select count(*)::int n from public.students where id=$1", [student])).rows[0].n, 1);
  assert.equal((await auth(U.stranger, "select count(*)::int n from public.students where id=$1", [student])).rows[0].n, 0);
});

// ---------------------------------------------------------------------------
// S1-018b. Before the fix: claim_guardian_invitation() re-activated ANY
// non-active membership, so a suspended accountant restored every staff
// permission by claiming a guardian invitation.
test("a guardian invitation cannot restore a suspended staff membership", async () => {
  const membership = (await root("select id from public.school_memberships where school_id=$1 and user_id=$2", [A, U.accountant])).rows[0].id;
  await auth(U.owner, "select public.set_membership_status($1,'suspended')", [membership]);
  assert.deepEqual((await auth(U.accountant, "select public.my_permissions($1) p", [A])).rows[0].p, []);

  const acctGuardian = (await auth(U.owner,
    `insert into public.guardians(school_id,full_name,phone,email,user_id) values($1,'Accountant Parent','+255700000043',$2,$3) returning id`,
    [A, `accountant.${tag}@r4.test`, U.accountant])).rows[0].id;
  await auth(U.owner,
    "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'father')",
    [A, student, acctGuardian]);

  const token = `gi_${"r4".repeat(24)}`;
  const hash = createHash("sha256").update(token).digest("hex");
  await auth(U.owner, "select public.create_guardian_invitation($1,$2,$3,14)", [acctGuardian, student, hash]);
  await assert.rejects(auth(U.accountant, "select public.claim_guardian_invitation($1)", [hash]),
    /suspended staff account/);
  assert.equal((await root("select status from public.school_memberships where id=$1", [membership])).rows[0].status, "suspended");
  assert.deepEqual((await auth(U.accountant, "select public.my_permissions($1) p", [A])).rows[0].p, []);

  // Restoring is a school decision; afterwards the same invitation works.
  await auth(U.owner, "select public.set_membership_status($1,'active')", [membership]);
  assert.equal((await auth(U.accountant, "select public.claim_guardian_invitation($1) r", [hash])).rows.length, 1);
  assert.equal((await root("select status from public.school_memberships where id=$1", [membership])).rows[0].status, "active");
});
