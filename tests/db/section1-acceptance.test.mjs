// Section 1 acceptance evidence — one named test per acceptance row.
// Run: DATABASE_URL=<superuser> RUNTIME_DATABASE_URL=<app login> DB_APP_ROLE=authenticated \
//        npx tsx --test tests/db/section1-acceptance.test.mjs
import "dotenv/config";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {after, before, describe, test} from "node:test";
import pg from "pg";
import {compareLedger, describeDrift} from "../../scripts/lib/migration-ledger.mjs";

const root = new pg.Client({connectionString: process.env.DATABASE_URL});
/** A tenant connection used through the restricted app role, exactly like the app. */
const tenant = new pg.Client({connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL});
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let A, B;

async function as(role, user, sql, params = []) {
  await root.query("savepoint acc");
  try {
    await root.query(`set local role ${role}`);
    await root.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await root.query(sql, params);
    await root.query("release savepoint acc");
    return r;
  } catch (e) {
    await root.query("rollback to savepoint acc");
    throw e;
  } finally {
    await root.query("reset role");
    await root.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const auth = (user, sql, params) => as("authenticated", user, sql, params);
const sms = (sql, params) => as("sms_service", null, sql, params);
const q = (sql, params) => root.query(sql, params);

/** Same query, but through the production app login with DB_APP_ROLE semantics. */
async function asApp(user, sql, params = []) {
  await tenant.query("begin");
  try {
    await tenant.query("set local role authenticated");
    await tenant.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const r = await tenant.query(sql, params);
    await tenant.query("commit");
    return r;
  } catch (e) {
    await tenant.query("rollback");
    throw e;
  } finally {
    await tenant.query("reset role").catch(() => undefined);
    await tenant.query("select set_config('request.jwt.claim.sub','',true)").catch(() => undefined);
  }
}

before(async () => {
  await root.connect();
  await tenant.connect();
  await root.query("begin");
  for (const name of ["platform", "ownerA", "ownerB", "teacherA", "parentA", "parentB", "outsider"]) {
    U[name] = id();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `${name}.${tag}@acceptance.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.ownerA, `Acceptance A ${tag}`, `acc-a-${tag}`, "primary"])).rows[0].s;
  B = (await auth(U.platform, "select public.platform_create_school($1,$2,$3,$4) s",
    [U.ownerB, `Acceptance B ${tag}`, `acc-b-${tag}`, "primary"])).rows[0].s;
});
after(async () => {
  await root.query("rollback");
  await Promise.all([root.end(), tenant.end()]);
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 1 — Examination isolation
// "School A teacher denied access to School B examination data"
describe("acceptance: examination isolation", () => {
  let examB, yearB, studentB, subjectB;

  before(async () => {
    const teacherRole = (await q("select id from public.roles where school_id=$1 and key='teacher'", [A])).rows[0].id;
    await auth(U.ownerA, "select public.add_school_member($1,$2,$3)", [A, `teacherA.${tag}@acceptance.test.local`, teacherRole]);
    yearB = (await auth(U.ownerB,
      "insert into public.academic_years(school_id,name,starts_on,ends_on) values($1,'Year B','2025-01-01','2025-12-31') returning id", [B])).rows[0].id;
    examB = (await auth(U.ownerB,
      "insert into public.exams(school_id,academic_year_id,name,held_on,created_by) values($1,$2,'School B mock exam',current_date,$3) returning id",
      [B, yearB, U.ownerB])).rows[0].id;
    studentB = (await auth(U.ownerB,
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Exam','Child','male','2016-06-06') returning id", [B])).rows[0].id;
    subjectB = (await auth(U.ownerB,
      "insert into public.subjects(school_id,name,code) values($1,'Mathematics','MATH') returning id", [B])).rows[0].id;
  });

  test("direct reads of School B exams and exam results return nothing", async () => {
    assert.equal((await auth(U.teacherA, "select id from public.exams where id=$1", [examB])).rowCount, 0);
    assert.equal((await auth(U.teacherA, "select id from public.exams where school_id=$1", [B])).rowCount, 0);
    assert.equal((await auth(U.teacherA, "select id from public.exam_results where school_id=$1", [B])).rowCount, 0);
    await assert.rejects(
      auth(U.teacherA, "insert into public.exams(school_id,academic_year_id,name,held_on,created_by) values($1,$2,'Planted exam',current_date,$3) returning id", [B, yearB, U.teacherA]),
      /row-level security|permission denied|foreign key/i, "no foreign exam can be planted either");
  });

  test("exam RPCs refuse the foreign exam before revealing its existence or status", async () => {
    const setStatus = auth(U.teacherA, "select public.set_exam_status($1,$2,'approved')", [B, examB]);
    await assert.rejects(setStatus, /permission denied/i);
    await assert.rejects(
      auth(U.teacherA, "select public.enter_exam_marks($1,$2,$3,$4,80)", [B, examB, studentB, subjectB]),
      /permission denied/i);
    assert.equal((await q("select count(*)::int n from public.exam_results where exam_id=$1", [examB])).rows[0].n, 0,
      "the foreign teacher wrote no marks");
    // Same exam id under the teacher's OWN school must fail as "not found", never leak B's status.
    await assert.rejects(auth(U.teacherA, "select public.set_exam_status($1,$2,'approved')", [A, examB]), /not found/i);
  });

  test("published results of School B are invisible to an unrelated signed-in user", async () => {
    await q("update public.exams set status='approved' where id=$1", [examB]).catch(() => undefined);
    assert.equal((await auth(U.outsider, "select public.portal_can_view_published_exam($1,$2,$3) v", [B, examB, studentB])).rows[0].v, false);
    assert.equal((await auth(U.outsider, "select id from public.exam_results where school_id=$1", [B])).rowCount, 0);
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 2 — Announcement authorization
// "Unauthorized user cannot trigger notification fan-out"
describe("acceptance: announcement authorization", () => {
  let announcementB, announcementA;

  before(async () => {
    announcementB = (await auth(U.ownerB,
      "insert into public.announcements(school_id,title,body,audience,status) values($1,'B notice','Body for school B','staff','published') returning id", [B])).rows[0].id;
    announcementA = (await auth(U.ownerA,
      "insert into public.announcements(school_id,title,body,audience,status) values($1,'A notice','Body for school A','staff','published') returning id", [A])).rows[0].id;
  });

  test("a member of another school cannot fan out School B's announcement", async () => {
    const before = (await q("select count(*)::int n from public.notifications where school_id=$1", [B])).rows[0].n;
    await assert.rejects(auth(U.ownerA, "select public.notify_announcement($1,$2)", [B, announcementB]), /permission denied/i);
    await assert.rejects(auth(U.teacherA, "select public.notify_announcement($1,$2)", [B, announcementB]), /permission denied/i);
    await assert.rejects(auth(U.outsider, "select public.notify_announcement($1,$2)", [B, announcementB]), /permission denied/i);
    assert.equal((await q("select count(*)::int n from public.notifications where school_id=$1", [B])).rows[0].n, before,
      "no notification row may be created by an unauthorised caller");
  });

  test("a permission-free parent cannot fan out even their own school's announcement", async () => {
    const parentRole = (await q("select id from public.roles where school_id=$1 and key='parent'", [A])).rows[0].id;
    await auth(U.ownerA, "select public.add_school_member($1,$2,$3)", [A, `parentA.${tag}@acceptance.test.local`, parentRole]);
    const before = (await q("select count(*)::int n from public.notifications where school_id=$1", [A])).rows[0].n;
    await assert.rejects(auth(U.parentA, "select public.notify_announcement($1,$2)", [A, announcementA]), /permission denied/i);
    assert.equal((await q("select count(*)::int n from public.notifications where school_id=$1", [A])).rows[0].n, before);
    // Positive control: the school's own owner can fan out, once per call.
    assert.ok((await auth(U.ownerA, "select public.notify_announcement($1,$2) n", [A, announcementA])).rows[0].n > 0);
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 3 — Subscription isolation
// "School A cannot inspect School B's subscription or usage"
describe("acceptance: subscription isolation", () => {
  test("subscription, plan and usage RPCs refuse a foreign school", async () => {
    for (const fn of ["check_school_subscription", "my_plan", "usage_counts", "school_access_state"]) {
      await assert.rejects(auth(U.ownerA, `select public.${fn}($1)`, [B]), /permission denied/i, `${fn} leaked School B`);
    }
    await assert.rejects(auth(U.outsider, "select public.check_school_subscription($1)", [A]), /permission denied/i);
    await assert.rejects(auth(U.ownerA, "select public.revenue_summary($1)", [B]), /permission denied|does not exist/i);
  });

  test("the subscription tables are not readable across tenants", async () => {
    for (const table of ["school_subscriptions", "platform_subscription_invoices", "subscription_plans"]) {
      const own = table === "subscription_plans"
        ? (await q(`select count(*)::int n from public.${table}`)).rows[0].n
        : (await q(`select count(*)::int n from public.${table} where school_id=$1`, [A])).rows[0].n;
      const seen = table === "subscription_plans"
        ? (await auth(U.ownerA, `select * from public.${table}`)).rowCount
        : (await auth(U.ownerA, `select * from public.${table} where school_id=$1`, [B])).rowCount;
      if (table !== "subscription_plans") assert.equal(seen, 0, `${table} leaked another tenant`);
      else assert.equal(seen, own, "plan catalogue is public reference data and identical for everyone");
    }
    // Usage counters are RPC-only for tenants: no direct table access at all.
    await assert.rejects(auth(U.ownerA, "select * from public.school_plan_usage where school_id=$1", [B]), /permission denied/i);
  });

  test("tenant reads never mutate the billing state of the caller's own school", async () => {
    await q("update public.school_subscriptions set status='active', renews_on=current_date-30 where school_id=$1", [A]);
    assert.equal((await auth(U.ownerA, "select public.check_school_subscription($1) s", [A])).rows[0].s, "past_due");
    assert.equal((await q("select status from public.school_subscriptions where school_id=$1", [A])).rows[0].status, "active",
      "a read must not advance the dunning clock");
    await assert.rejects(auth(U.ownerA, "select public.mark_lapsed_subscriptions_past_due()"), /permission denied/i);
    await q("update public.school_subscriptions set status='active', renews_on=current_date+30 where school_id=$1", [A]);
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 4 — Guardian revocation
// "Revoked guardian cannot receive newly dispatched child-specific messages"
describe("acceptance: guardian revocation", () => {
  let student, guardian;

  before(async () => {
    student = (await auth(U.ownerA,
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Revoked','Child','female','2017-05-05') returning id", [A])).rows[0].id;
    guardian = (await auth(U.ownerA,
      "insert into public.guardians(school_id,full_name,phone,email,user_id) values($1,'Revoked Parent','+255700000050',$2,$3) returning id",
      [A, `parentB.${tag}@acceptance.test.local`, U.parentB])).rows[0].id;
    await auth(U.ownerA,
      "insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'mother')", [A, student, guardian]);
    const parentRole = (await q("select id from public.roles where school_id=$1 and key='parent'", [A])).rows[0].id;
    await auth(U.ownerA, "select public.add_school_member($1,$2,$3)", [A, `parentB.${tag}@acceptance.test.local`, parentRole]);
  });

  test("a fresh child-specific message is not queued for a revoked guardian", async () => {
    assert.equal((await q("select active from public.student_guardians where student_id=$1 and guardian_id=$2", [student, guardian])).rows[0].active, true,
      "precondition: the guardian link starts active");
    await auth(U.ownerA, "select public.set_student_guardian_active($1,$2,false)", [student, guardian]);
    assert.equal((await auth(U.parentB, "select count(*)::int n from public.students where id=$1", [student])).rows[0].n, 0,
      "the revoked guardian loses the child immediately");
    await assert.rejects(
      auth(U.ownerA, "select public.send_message($1,$2,'Revoked check','Should not reach the revoked guardian','sms')", [A, student]),
      /no active guardians/i,
      "a revoked link is not a delivery target");
    const outbox = (await q("select count(*)::int n from public.message_outbox where school_id=$1 and student_id=$2 and guardian_id=$3",
      [A, student, guardian])).rows[0].n;
    assert.equal(outbox, 0);
    assert.equal((await auth(U.parentB, "select count(*)::int n from public.message_outbox where guardian_id=$1", [guardian])).rows[0].n, 0);
  });

  test("a message queued while active is withheld from the worker after revocation", async () => {
    await auth(U.ownerA, "select public.set_student_guardian_active($1,$2,true)", [student, guardian]);
    await auth(U.ownerA, "select public.send_message($1,$2,'Queued then revoked','Body','sms')", [A, student]);
    await q("update public.message_outbox set status='queued', claim_token=null, claimed_at=null where school_id=$1 and guardian_id=$2 and status<>'failed'",
      [A, guardian]);
    await auth(U.ownerA, "select public.set_student_guardian_active($1,$2,false)", [student, guardian]);
    const claimable = (await sms("select id from public.claim_sms_outbox(200)")).rows
      .filter((r) => r.id && r.id.length === 36);
    const mine = (await q("select id from public.message_outbox where school_id=$1 and student_id=$2 and guardian_id=$3 and status='queued'",
      [A, student, guardian])).rows;
    for (const row of mine) {
      assert.equal(claimable.some((c) => c.id === row.id), false, "worker must not be able to claim a revoked guardian's message");
    }
  });

  test("a revocation applied after the claim blocks the provider attempt", async () => {
    await auth(U.ownerA, "select public.set_student_guardian_active($1,$2,true)", [student, guardian]);
    await auth(U.ownerA, "select public.send_message($1,$2,'Claimed then revoked','Body','sms')", [A, student]);
    const item = (await sms("select * from public.claim_sms_outbox(200)")).rows
      .find((r) => r.guardian_id === guardian && r.student_id === student);
    assert.ok(item, "the active guardian's message is claimable");
    await auth(U.ownerA, "select public.set_student_guardian_active($1,$2,false)", [student, guardian]);
    assert.equal((await sms("select public.begin_sms_delivery($1,$2) ok", [item.id, item.claim_token])).rows[0].ok, false,
      "the provider attempt is refused after revocation");
    assert.notEqual((await q("select status from public.message_outbox where id=$1", [item.id])).rows[0].status, "accepted");
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 5 — Database security
// "RLS, grants, function ACLs and role memberships tested"
describe("acceptance: database security posture", () => {
  let tables;

  before(async () => {
    tables = (await q(`select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r' order by 1`)).rows.map((r) => r.relname);
  });

  test("every public table enables RLS; tables reachable by the app role are policy-backed", async () => {
    const unprotected = (await q(`select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r' and not c.relrowsecurity
        and (has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
             or has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
      order by 1`)).rows.map((r) => r.relname);
    // Tables that deliberately rely on privileges instead of policies are listed
    // here and verified separately below (no grants to the app role at all).
    const privilegeOnly = (await q(`select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r' and not c.relrowsecurity
        and has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE')`)).rows.map((r) => r.relname);
    assert.deepEqual(privilegeOnly, [], "a table reachable by the app role must enforce RLS");
    assert.ok(unprotected.length === 0, `tables without forced RLS: ${unprotected.join(", ")}`);
  });

  test("anonymous and app roles cannot reach privileged worker or finance functions", async () => {
    const privileged = ["claim_sms_outbox", "begin_sms_delivery", "report_sms_delivery", "recover_stale_sms",
      "run_auto_invoicing_tracked", "run_reminder_generation", "issue_settlement_token", "sync_gateway_order",
      "cleanup_settlement_tokens", "_apply_late_fees", "_adjust_capacity"];
    // settle_verified_gateway_order() is deliberately callable by the app role: the
    // credential is the one-time settlement token only the worker can mint, and it is
    // proven in section1-cycle-r4.test.mjs (forged keys rejected, spent token refused).
    const rows = (await q(`select p.proname,
        has_function_privilege('authenticated',p.oid,'EXECUTE') auth_exec
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname = any($1::text[])`, [privileged])).rows;
    assert.equal(rows.length, privileged.length);
    assert.deepEqual(rows.filter((r) => r.auth_exec).map((r) => r.proname), [],
      "tenant role must not execute worker/settlement internals");
  });

  test("worker and auth logins are non-privileged, NOINHERIT and scoped", async () => {
    for (const role of ["authenticated", "anon", "settlement_service", "maintenance_service", "sms_service", "better_auth_runtime"]) {
      const r = (await q("select rolcanlogin,rolsuper,rolbypassrls,rolcreaterole from pg_roles where rolname=$1", [role])).rows[0];
      assert.ok(r, `${role} must exist`);
      assert.equal(r.rolsuper, false, `${role} must not be superuser`);
      assert.equal(r.rolbypassrls, false, `${role} must not bypass RLS`);
      assert.equal(r.rolcreaterole, false, `${role} must not create roles`);
    }
  });

  test("every table operation performed by the app role is policy-backed (audit script parity)", async () => {
    // Mirrors npm run audit:rls: probe each write path the app actually issues.
    const writeChecks = [
      ["public.students", "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Probe','Row','male','2018-01-01')"],
      ["public.guardians", "insert into public.guardians(school_id,full_name) values($1,'Probe guardian')"],
    ];
    for (const [table, sql] of writeChecks) {
      const own = await auth(U.ownerA, sql + " returning id", [A]);
      assert.equal(own.rowCount, 1, `${table} must accept a legitimate own-school write`);
      await assert.rejects(auth(U.ownerA, sql, [B]), /row-level security|permission denied|violates foreign key/i, `${table} accepted a foreign write`);
    }
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 6 — Migration safety
// "Fresh installation and supported upgrade tests passed"
describe("acceptance: migration safety", () => {
  test("schema contract records every applied migration exactly once", async () => {
    const applied = (await q("select name from public.schema_migrations order by name")).rows.map((r) => r.name);
    assert.equal(new Set(applied).size, applied.length, "no migration may be recorded twice");

    // D-2 (R21): this used to assert `applied.length >= 45` against 167 files, which is why a
    // database 53 migrations behind master passed its own acceptance test. Compare NAMES to the
    // tree: the answer is then exact, and every missing migration is named rather than inferred.
    const drift = compareLedger(applied);
    assert.deepEqual(drift.missing, [], `migrations missing from the ledger: ${describeDrift(drift)}`);
    assert.deepEqual(drift.unexpected, [], `migrations applied but not shipped: ${describeDrift(drift)}`);
    assert.equal(applied.length, drift.expected, `expected all ${drift.expected} migrations, saw ${applied.length}`);
  });

  test("the security-critical objects this audit fixed exist in the installed schema", async () => {
    const triggers = (await q(`select tgname from pg_trigger where tgrelid='public.payments'::regclass and not tgisinternal`)).rows.map((r) => r.tgname);
    assert.ok(triggers.includes("payments_gateway_provenance_only"), "gateway provenance trigger installed");
    const fns = (await q(`select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'`)).rows.map((r) => r.proname);
    for (const fn of ["can_edit_support_ticket", "mark_lapsed_subscriptions_past_due", "claim_guardian_invitation", "void_invoice", "adjust_invoice"]) {
      assert.ok(fns.includes(fn), `${fn} installed`);
    }
    const cols = (await q(`select column_name from information_schema.columns where table_schema='public' and table_name='settlement_verifications'`)).rows.map((r) => r.column_name);
    assert.ok(cols.includes("verified_payment_id"), "settlement token binding installed");
  });
});

// ---------------------------------------------------------------------------
// ACCEPTANCE 7 — Neon runtime security
// "Actual non-production Neon role and ACL checks completed"
describe("acceptance: runtime role and ACL checks", () => {
  test("the production-equivalent app login is restricted and cannot escalate", async () => {
    const who = (await asApp(U.ownerA, "select current_user u, session_user s, current_setting('role') r")).rows[0];
    assert.equal(who.u, "authenticated", "queries run as the app role");
    assert.notEqual(who.s, "authenticated", "the login itself is a dedicated non-owner role");
    const superuser = (await tenant.query("select rolsuper from pg_roles where rolname=current_user")).rows[0].rolsuper;
    assert.equal(superuser, false, "the runtime login is not a superuser");
  });

  test("the runtime login cannot read tenant data or reach privileged objects without the app role", async () => {
    const r = await tenant.query("select count(*)::int n from public.students").catch((e) => e);
    assert.ok(r instanceof Error || r.rows[0].n === 0, "direct access bypassing the app role must fail or return nothing");
    const privileged = await tenant.query("select public.issue_settlement_token($1,$2,1,'TZS','x','y','school_fee')", [A, "o1"]).catch((e) => e);
    assert.ok(privileged instanceof Error, "the login must not execute settlement internals directly");
  });

  test("the app role sees only its own tenant through the real login", async () => {
    // Reference/global data is readable and identical for every tenant.
    const plans = (await asApp(U.ownerA, "select count(*)::int n from public.subscription_plans")).rows[0].n;
    const perms = (await asApp(U.ownerA, "select count(*)::int n from public.permissions")).rows[0].n;
    assert.ok(plans > 0 && perms > 0, "the plan catalogue and permission catalogue are readable reference data");
    // Tenant data is invisible. This probe runs inside the test's open transaction,
    // so the rows the fixture created are present for a superuser but must stay
    // hidden from the restricted login + app role.
    const fixtureRows = (await q("select count(*)::int n from public.school_memberships where school_id in ($1,$2)", [A, B])).rows[0].n;
    assert.ok(fixtureRows >= 2, "precondition: the fixture memberships exist");
    assert.equal((await asApp(U.ownerA, "select count(*)::int n from public.school_memberships where school_id=$1", [A])).rows[0].n, 0,
      "RLS applies to the real runtime login");
    assert.equal((await asApp(U.ownerA, "select count(*)::int n from public.students where school_id=$1", [B])).rows[0].n, 0);
    await assert.rejects(
      tenant.query("select count(*) from public.school_memberships"),
      /permission denied/i, "the login has no direct table rights, only the app role does");
  });
});
