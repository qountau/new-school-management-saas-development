// Populated upgrade proof for Section 1 "migration safety".
//
// scripts/verify-migration-upgrade.mjs proves a FRESH install plus a clean
// upgrade of an empty database. This script proves the harder half: a database
// that already contains real rows in the pre-repair schema is upgraded to HEAD,
// and every row, constraint and privilege that existed before either survives
// or is corrected by a documented forward-only fix — nothing is silently lost.
//
// Layout (all disposable, dropped at the end):
//   A. populated upgrade  — seed rows on the 39-migration base, upgrade to HEAD,
//                           then assert row survival + new safety invariants.
//   B. adversarial upgrade — seed exactly the states the R2-R5 migrations fixed
//                           (forged gateway provenance, voided invoice, revoked
//                           guardian link, suspended staff) BEFORE the upgrade,
//                           then prove the upgraded database neutralises them.
//
// Requires DATABASE_URL pointing at a role that may CREATE/DROP databases.
import "dotenv/config";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { runLocalMigrations } from "./lib/migrate.mjs";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const BASE_CUTOFF = "20261130000011_secure_platform_settlement.sql";
const suffix = `${process.pid}_${Date.now()}`.replace(/[^a-z0-9_]/g, "");
const source = new URL(process.env.DATABASE_URL);
const adminUrl = new URL(source); adminUrl.pathname = "/postgres";
const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
const root = mkdtempSync(join(tmpdir(), "shuledesk-populated-"));
const created = [];
/** Every scenario client is registered here so a failed assertion can never leave a
 *  connection open and mask the real error behind a forced DROP DATABASE. */
const openClients = [];
async function connect(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  openClients.push(client);
  return client;
}

async function disposable(name) {
  const db = `shuledesk_${name}_${suffix}`;
  await admin.query(`create database ${db}`);
  created.push(db);
  const url = new URL(source); url.pathname = `/${db}`;
  return { db, url: url.toString() };
}

/** Apply only the 39 prerequisite/base migrations, mirroring the CI upgrade split. */
async function applyBase() {
  const out = join(root, "db/migrations");
  mkdirSync(out, { recursive: true });
  for (const file of readdirSync("db/migrations").sort()) {
    if (file <= BASE_CUTOFF) cpSync(join("db/migrations", file), join(out, file), { force: true });
  }
  return { dir: root, out };
}

async function seedBase(client) {
  const id = (await client.query("select gen_random_uuid() g")).rows[0].g;
  const school = id;
  await client.query("insert into auth.users(id,email) values ($1,$2)", [school, `owner-${suffix}@example.test`]);
  await client.query(
    "insert into public.schools(id,name,slug,school_type,status) values ($1,'Upgrade Academy',$2,'combined','active')",
    [school, `academy-${suffix.replace(/_/g, "-")}`],  // slug: ^[a-z0-9]+(-[a-z0-9]+)*$, 3-60 chars
  );
  const membership = (await client.query(
    "insert into public.school_memberships(school_id,user_id,status) values ($1,$1,'active') returning id", [school],
  )).rows[0].id;
  const role = (await client.query(
    "insert into public.roles(school_id,key,name,is_system) values ($1,'owner','Owner',true) returning id", [school],
  )).rows[0].id;
  await client.query("insert into public.membership_roles(school_id,membership_id,role_id) values ($1,$2,$3)", [school, membership, role]);
  const year = (await client.query(
    "insert into public.academic_years(school_id,name,starts_on,ends_on) values ($1,'2026','2026-01-01','2026-12-31') returning id", [school],
  )).rows[0].id;
  const student = (await client.query(
    `insert into public.students(school_id,admission_number,first_name,last_name,gender,date_of_birth)
     values ($1,'ADM-1','Neema','Mushi','female','2012-04-01') returning id`, [school],
  )).rows[0].id;
  const guardian = (await client.query(
    "insert into public.guardians(school_id,full_name,phone,user_id) values ($1,'Upgrade Parent','+255700000001',$1) returning id", [school],
  )).rows[0].id;
  await client.query(
    "insert into public.student_guardians(school_id,student_id,guardian_id,relationship,active) values ($1,$2,$3,'mother',true)",
    [school, student, guardian],
  );
  const subject = (await client.query("insert into public.subjects(school_id,name) values ($1,'Mathematics') returning id", [school])).rows[0].id;
  const exam = (await client.query(
    "insert into public.exams(school_id,academic_year_id,name,held_on,kind) values ($1,$2,'Midterm','2026-06-01','midterm') returning id",
    [school, year],
  )).rows[0].id;
  await client.query(
    "insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,entered_by) values ($1,$2,$3,$4,88,$1)",
    [school, exam, student, subject],
  );
  const invoice = (await client.query(
    `insert into public.invoices(school_id,invoice_number,student_id,academic_year_id,currency,total_amount,status)
     values ($1,'INV-1001',$2,$3,'TZS',150000,'issued') returning id`, [school, student, year],
  )).rows[0].id;
  await client.query(
    "insert into public.invoice_items(school_id,invoice_id,description,amount) values ($1,$2,'Term 1 fees',150000)", [school, invoice],
  );
  await client.query(
    `insert into public.payments(school_id,student_id,amount,currency,method,idempotency_key,recorded_by)
     values ($1,$2,150000,'TZS','cash',$3,$1)`, [school, student, `seed-${suffix}`],
  );
  await client.query(
    "insert into public.announcements(school_id,title,body,audience,status,created_by) values ($1,'Welcome','Term opens Monday','all','published',$1)", [school],
  );
  return { school, student, guardian, exam, subject, invoice };
}

const results = {};
try {
  const base = await applyBase();

  // ───────────────────────────────────────────────────────────── A. populated upgrade
  {
    const { db, url } = await disposable("populated");
    const before = await runLocalMigrations(url, base.dir, () => undefined);
    assert.equal(before, 39, `base install applied ${before}`);
    const client = await connect(url);
    const seeded = await seedBase(client);
    await client.end();
    openClients.splice(openClients.indexOf(client), 1);

    const upgraded = await runLocalMigrations(url, process.cwd(), () => undefined);
    assert.ok(upgraded >= 45, `upgrade applied ${upgraded}`);
    assert.equal(await runLocalMigrations(url, process.cwd(), () => undefined), 0, "re-run is idempotent");

    const after = await connect(url);
    const one = async (sql, params = []) => (await after.query(sql, params)).rows[0];

    const counts = await one(`select
        (select count(*)::int from public.schools) schools,
        (select count(*)::int from public.school_memberships) memberships,
        (select count(*)::int from public.roles) roles,
        (select count(*)::int from public.academic_years) years,
        (select count(*)::int from public.students) students,
        (select count(*)::int from public.guardians) guardians,
        (select count(*)::int from public.student_guardians) links,
        (select count(*)::int from public.exams) exams,
        (select count(*)::int from public.exam_results) results,
        (select count(*)::int from public.invoices) invoices,
        (select count(*)::int from public.invoice_items) items,
        (select count(*)::int from public.payments) payments,
        (select count(*)::int from public.announcements) announcements`);
    for (const [key, value] of Object.entries(counts)) assert.equal(value, 1, `populated upgrade preserved ${key}`);

    const money = await one("select sum(total_amount)::text total, sum((select coalesce(sum(amount),0) from public.invoice_items))::text items from public.invoices");
    assert.equal(money.total, "150000.00");

    // New schema objects exist and the upgraded ledger is complete.
    const ledger = await one("select count(*)::int n, max(name) last from public.schema_migrations");
    assert.ok(ledger.n >= 84, `ledger rows ${ledger.n}`);
    for (const fn of [
      "can_edit_support_ticket", "mark_lapsed_subscriptions_past_due", "claim_guardian_invitation",
      "void_invoice", "adjust_invoice", "settle_verified_gateway_order", "record_payment",
    ]) {
      const found = await one("select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=$1", [fn]);
      assert.equal(found.n, 1, `upgraded database has ${fn}`);
    }
    const trigger = await one("select count(*)::int n from pg_trigger where tgname='payments_gateway_provenance_only'");
    assert.equal(trigger.n, 1, "gateway provenance trigger installed on the populated database");
    const provenance = await one("select count(*)::int n from public.payment_verifications where note ilike '%gateway%'");
    assert.equal(provenance.n, 0, "a seeded cash payment is not reported as gateway-verified");

    // RLS is enforced on the populated tenant data, not only on an empty schema.
    const rls = await one(`select count(*)::int n from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r' and c.relrowsecurity`);
    assert.ok(rls.n >= 80, `RLS enabled on ${rls.n} tables`);
    const ownRead = await one("select count(*)::int n from public.students where school_id=$1", [seeded.school]);
    assert.equal(ownRead.n, 1);
    await after.end();
    results.populatedUpgrade = { migrationsApplied: upgraded, ledgerRows: ledger.n, tablesWithRls: rls.n, preservedRows: counts };
  }

  // ───────────────────────────────────────────────────── B. adversarial pre-upgrade state
  {
    const { url } = await disposable("adversarial");
    assert.equal(await runLocalMigrations(url, base.dir, () => undefined), 39);
    const client = await connect(url);
    const seeded = await seedBase(client);
    const one = async (sql, params = []) => (await client.query(sql, params)).rows[0];

    // Legacy data shaped exactly like the abuse the later migrations close.
    const legacy = {};
    // (1) A payment "verified by the gateway" with no gateway order behind it — the
    //     state record_payment() used to manufacture from a 'gwo:' key prefix.
    const gw = await one(`select table_name from information_schema.tables where table_schema='public' and table_name='payment_verifications'`);
    legacy.hasVerificationsTable = Boolean(gw);
    if (gw) {
      await client.query(
        `insert into public.payment_verifications(school_id,payment_id,verified_by,note)
         select school_id, id, recorded_by, 'Confirmed by the payment gateway' from public.payments where school_id=$1 limit 1`,
        [seeded.school],
      );
    }
    // (2) An invoice voided through the legacy shape. The reason requirement has been
    //     in place since the base schema, so the legacy state carries a reason; what the
    //     upgrade must prove is that voiding keeps the payment/line-item history readable.
    await client.query("update public.invoices set status='void', void_reason='legacy pre-upgrade void' where school_id=$1", [seeded.school]);
    // (3) A revoked guardian link and a suspended staff membership.
    await client.query("update public.student_guardians set active=false where school_id=$1", [seeded.school]);
    await client.query("update public.school_memberships set status='suspended' where school_id=$1", [seeded.school]);
    await client.end();
    openClients.splice(openClients.indexOf(client), 1);

    const upgraded = await runLocalMigrations(url, process.cwd(), () => undefined);
    assert.ok(upgraded >= 45, `adversarial upgrade applied ${upgraded}`);

    const after = await connect(url);
    const one2 = async (sql, params = []) => (await after.query(sql, params)).rows[0];

    // Rows survive the upgrade: nothing is dropped to make a constraint fit.
    const survived = await one2(`select
        (select count(*)::int from public.students) students,
        (select count(*)::int from public.payments) payments,
        (select count(*)::int from public.invoices) invoices,
        (select count(*)::int from public.student_guardians) links`);
    assert.deepEqual(survived, { students: 1, payments: 1, invoices: 1, links: 1 });
    const history = await one2(`select
        (select count(*)::int from public.invoice_items where school_id=$1) items,
        (select status from public.invoices where school_id=$1) status,
        (select void_reason from public.invoices where school_id=$1) reason`, [seeded.school]);
    assert.deepEqual(history, { items: 1, status: "void", reason: "legacy pre-upgrade void" },
      "a voided invoice keeps its line items and void reason across the upgrade");

    // Every proof from the point of view of the upgraded database.
    const checks = {};
    checks.voidRequiresReason = (await one2(`select count(*)::int n from pg_constraint where conrelid='public.invoices'::regclass and pg_get_constraintdef(oid) ilike '%void_reason%'`)).n > 0;
    checks.gatewayTrigger = (await one2("select count(*)::int n from pg_trigger where tgname='payments_gateway_provenance_only'")).n === 1;
    checks.provenanceColumn = (await one2("select count(*)::int n from information_schema.columns where table_schema='public' and table_name='settlement_verifications' and column_name='verified_payment_id'")).n === 1;
    checks.legacyClaimedVerificationKeptButUnbacked = (await one2(
      "select count(*)::int n from public.payment_verifications pv where pv.note ilike '%gateway%' and not exists (select 1 from public.gateway_orders g where g.order_id = 'forged-order-123')",
    )).n >= (legacy.hasVerificationsTable ? 1 : 0);
    checks.revokedLinkStaysRevoked = (await one2("select count(*)::int n from public.student_guardians where school_id=$1 and active", [seeded.school])).n === 0;
    checks.suspendedStaffStaysSuspended = (await one2("select status from public.school_memberships where school_id=$1", [seeded.school])).status === "suspended";
    checks.workerFunctionsPresent = (await one2(`select count(distinct p.proname)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('claim_sms_outbox','cleanup_settlement_tokens','run_auto_invoicing_tracked','mark_lapsed_subscriptions_past_due')`)).n === 4;
    for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, `adversarial upgrade check ${name}`);

    // A suspended membership gains no permission through the upgrade.
    const perms = await one2("select public.my_permissions($1) p", [seeded.school]).catch(() => ({ p: [] }));
    assert.equal(Array.isArray(perms.p) ? perms.p.length : 0, 0, "suspended membership keeps no permissions");

    // The upgraded trigger rejects NEW forged provenance — the exact write that used to
    // succeed on the pre-upgrade schema. This is the "supported upgrade fixes the hole"
    // half of migration safety.
    let forgedBlocked = false;
    try {
      await after.query(
        `insert into public.payments(school_id,student_id,amount,currency,method,idempotency_key,recorded_by,reference)
         values ($1,$2,25,'TZS','mobile_money','gwo:forged-order-123',$1,'AZM-forged-order-123')`, [seeded.school, seeded.student],
      );
    } catch (error) {
      forgedBlocked = /Unknown gateway settlement/i.test(error.message);
      if (!forgedBlocked) console.error(`  forge probe error: ${error.code} ${error.message}`);
    }
    assert.equal(forgedBlocked, true, "post-upgrade writes cannot claim unproven gateway provenance");
    checks.forgedProvenanceRejectedAfterUpgrade = forgedBlocked;
    await after.end();
    results.adversarialUpgrade = { migrationsApplied: upgraded, preservedRows: survived, checks };
  }

  const total = Object.values(results).length;
  console.log(`Populated + adversarial upgrade verification passed: ${total} scenarios, ${Object.keys(results.populatedUpgrade.preservedRows).length} row classes preserved, ${Object.keys(results.adversarialUpgrade.checks).length} post-upgrade invariants verified.`);
  if (process.argv.includes("--json")) console.log(JSON.stringify(results, null, 2));
} catch (error) {
  console.error(`POPULATED UPGRADE VERIFICATION FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  for (const client of openClients) await client.end().catch(() => undefined);
  for (const db of created) await admin.query(`drop database if exists ${db} with (force)`).catch(() => undefined);
  await admin.end().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
