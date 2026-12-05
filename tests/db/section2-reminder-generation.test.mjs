// SECTION 2 — G: background jobs. run_reminder_generation().
//
// S2-018. The reminders cron route (src/app/api/cron/reminders/route.ts) calls
// `select public.run_reminder_generation()` under the maintenance_service role
// with NO request identity. Three defects were found and are locked down here:
//
//  1. message_outbox.created_by is `not null default auth.uid()`. Because the job
//     has no identity, auth.uid() was NULL and EVERY enqueue raised 23502, so no
//     fee-reminder SMS could ever be queued for any school. The function now
//     attributes the row to platform_automation_actor().
//  2. Dedup was `if exists (...) then continue` followed by a plain INSERT into
//     reminder_log, which has UNIQUE(school_id, dedup_key). Two overlapping runs
//     both passed the check and the loser raised 23505, aborting the WHOLE call
//     and dropping every remaining stage for every remaining school. The row is
//     now claimed with ON CONFLICT DO NOTHING, before the outbox enqueue, so a
//     losing run skips without double-sending.
//  3. `if v_stage.school_id <> v_last_school` is NULL when v_last_school is NULL,
//     so the FIRST school was never counted. Now uses IS DISTINCT FROM.
//
// The pre-existing runtime-role contract test only asserted the return was an
// object on an EMPTY database, so it passed throughout while the feature was
// dead. These tests build a real invoice so the enqueue path actually executes.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
const U = {};
let school;
let year;
let student;
let guardian;
let invoice;
let stage;

const root = (t, p = []) => c.query(t, p);

// Mirrors withWorkerRole(): switch to the restricted worker role with no identity.
const asWorker = async (text, params = []) => {
  await c.query("savepoint w");
  try {
    await c.query("set local role maintenance_service");
    const r = await c.query(text, params);
    await c.query("release savepoint w");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint w");
    throw e;
  } finally {
    await c.query("reset role");
  }
};

before(async () => {
  await c.connect();
  // The suite runs in one transaction so fixtures never persist; the dev DB has
  // no domain rows, so the fixture must be built explicitly.
  await c.query("begin");

  school = (await root(
    `insert into public.schools (name, slug, school_type, status)
     values ($1, $2, 'primary', 'active') returning id`,
    [`Reminder ${tag}`, `rem-${tag}`])).rows[0].id;
  await root(
    `insert into public.school_settings (school_id, currency, admission_number_prefix)
     values ($1, 'TZS', 'ADM')`, [school]);
  year = (await root(
    `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
     values ($1, '2026', '2026-01-01', '2026-12-31', true) returning id`, [school])).rows[0].id;
  student = (await root(
    `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
     values ($1, 'Asha', 'Juma', 'female', '2018-01-01') returning id`, [school])).rows[0].id;
  guardian = (await root(
    `insert into public.guardians (school_id, full_name, phone)
     values ($1, 'Juma Ally', '+255700000001') returning id`, [school])).rows[0].id;
  // student_guardians.relationship is NOT NULL.
  await root(
    `insert into public.student_guardians (school_id, student_id, guardian_id, relationship, active)
     values ($1, $2, $3, 'father', true)`, [school, student, guardian]);

  // Due today + offset 0 means the stage fires on the same run.
  invoice = (await root(
    `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                  currency, total_amount, issued_on, due_on, status)
     values ($1, $2, $3, $4, 'TZS', 100000, current_date - 10, current_date, 'issued')
     returning id`,
    [school, student, year, `RML-${tag}`])).rows[0].id;
  stage = (await root(
    `insert into public.reminder_stages (school_id, name, offset_days, sort_order, is_active)
     values ($1, 'Due today', 0, 1, true) returning id`, [school])).rows[0].id;
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("S2-018 reminder generation", () => {
  test("queues a reminder without a request identity (created_by is attributed)", async () => {
    const before = await root("select count(*)::int n from public.message_outbox where school_id = $1", [school]);
    const r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
    assert.equal(typeof r, "object", "job returned a JSON summary");

    const rows = (await root(
      `select id, channel, status, created_by from public.message_outbox
       where school_id = $1 and guardian_id = $2`, [school, guardian])).rows;
    assert.equal(rows.length, 1, "exactly one reminder was enqueued");
    assert.equal(rows.length, before.rows[0].n + 1);
    assert.equal(rows[0].channel, "sms");
    assert.equal(rows[0].status, "queued");
    assert.ok(rows[0].created_by, "created_by was populated (no 23502 null violation)");
    // Attributed to the documented automation identity, not to a human.
    const actor = (await root("select public.platform_automation_actor() a")).rows[0].a;
    assert.equal(rows[0].created_by, actor);

    const log = (await root(
      `select status, amount, balance from public.reminder_log
       where school_id = $1 and invoice_id = $2`, [school, invoice])).rows;
    assert.equal(log.length, 1, "the reminder was recorded in reminder_log");
    assert.equal(log[0].status, "queued");
    assert.equal(r.queued >= 1, true);
  });

  test("schools counter includes the first school (IS DISTINCT FROM)", async () => {
    const r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
    const expected = (await root(
      `select count(distinct rs.school_id)::int n
         from public.reminder_stages rs
         join public.schools s on s.id = rs.school_id and s.status = 'active'
        where rs.is_active`)).rows[0].n;
    assert.equal(r.schools, expected, "every active school with a stage is counted");
    assert.ok(r.schools >= 1, "the first school is not skipped by NULL comparison");
  });

  test("a repeat run is deduplicated and does not double-send", async () => {
    const beforeOutbox = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [school])).rows[0].n;
    const r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
    const afterOutbox = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [school])).rows[0].n;

    assert.equal(afterOutbox, beforeOutbox, "no additional SMS was enqueued");
    assert.equal(r.skipped >= 1, true, "the duplicate was counted as skipped");
  });

  test("a pre-existing reminder_log row cannot abort the whole job (ON CONFLICT)", async () => {
    // Simulate the loser of a concurrent race: the dedup key already exists in the
    // table even though this run never wrote it. A plain INSERT would raise 23505
    // here and abort the entire call.
    const key = `${school}:${invoice}:${stage}:${new Date().toISOString().slice(0, 10)}`;
    await root(
      `insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                        guardian_id, student_id, channel, status, dedup_key,
                                        amount, balance, due_date, suppress_reason)
       values ($1, $2, $3, 'Due today', $4, $5, 'sms', 'queued', $6, '100000', '100000', null, null)
       on conflict (school_id, dedup_key) do nothing`,
      [school, invoice, stage, guardian, student, key]);

    const beforeOutbox = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [school])).rows[0].n;

    // Must not throw: this is the regression that used to kill every later school.
    const r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
    assert.equal(typeof r, "object", "the job completed instead of raising 23505");

    const afterOutbox = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [school])).rows[0].n;
    assert.equal(afterOutbox, beforeOutbox, "the losing run did not emit a duplicate SMS");

    const log = (await root(
      "select count(*)::int n from public.reminder_log where school_id = $1 and dedup_key = $2",
      [school, key])).rows[0].n;
    assert.equal(log, 1, "the dedup key still has exactly one row");
  });

  test("a queued reminder is claimable by the sms worker (queue contract)", async () => {
    // S2-018's value depends on the other half of the pipeline: a reminder queued
    // under maintenance_service must be a first-class citizen of the sms queue.
    await c.query("savepoint sms");
    try {
      await c.query("set local role sms_service");
      const rows = (await c.query("select * from public.claim_sms_outbox(50)")).rows
        .filter((r) => r.school_id === school);
      assert.equal(rows.length >= 1, true, "the reminder is claimable by sms_service");
      assert.ok(rows[0].body, "the claim returns the message body");
      assert.ok(rows[0].claim_token, "the claim issues a token (prevents double-send)");

      // Claiming moves the row to 'processing', so a second claim cannot pick it up.
      const again = (await c.query("select * from public.claim_sms_outbox(50)")).rows
        .filter((r) => r.school_id === school);
      assert.equal(again.length, 0, "a claimed reminder is not handed out twice");
    } finally {
      await c.query("rollback to savepoint sms");
      await c.query("reset role");
    }
  });

  test("one school at its SMS quota does not abort reminders for others (S2-021)", async () => {
    // guard_sms_limit() raises 54000 at the plan's monthly allowance. Before this
    // fix that exception terminated the whole function call, so a single tenant at
    // quota silently stopped fee reminders for every other school.
    const sfx = randomUUID().slice(0, 6);
    const capped = (await root(
      `insert into public.schools (name, slug, school_type, status)
       values ($1, $2, 'primary', 'active') returning id`,
      [`Capped ${sfx}`, `cap-${sfx}`])).rows[0].id;
    await root(
      `insert into public.school_settings (school_id, currency, admission_number_prefix)
       values ($1, 'TZS', 'ADM')`, [capped]);
    await root(
      `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
       values ($1, '2026', '2026-01-01', '2026-12-31', true)`, [capped]);
    const cs = (await root(
      `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
       values ($1, 'Capped', 'Pupil', 'male', '2018-01-01') returning id`, [capped])).rows[0].id;
    const cg = (await root(
      `insert into public.guardians (school_id, full_name, phone)
       values ($1, 'Capped Guardian', '+255700000033') returning id`, [capped])).rows[0].id;
    await root(
      `insert into public.student_guardians (school_id, student_id, guardian_id, relationship, active)
       values ($1, $2, $3, 'mother', true)`, [capped, cs, cg]);
    const cy = (await root(
      "select id from public.academic_years where school_id = $1", [capped])).rows[0].id;
    await root(
      `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                    currency, total_amount, issued_on, due_on, status)
       values ($1, $2, $3, $4, 'TZS', 90000, current_date - 5, current_date, 'issued')`,
      [capped, cs, cy, `CAP-${sfx}`]);
    await root(
      `insert into public.reminder_stages (school_id, name, offset_days, sort_order, is_active)
       values ($1, 'Due today', 0, 1, true)`, [capped]);

    // Consume the whole monthly allowance for this one school.
    const max = (await root("select (public._plan_internal($1)).max_sms_per_month m", [capped])).rows[0].m;
    await root(
      `insert into public.sms_monthly_usage (school_id, usage_month, reserved)
       values ($1, date_trunc('month', current_date)::date, $2)`, [capped, max]);

    // An independent healthy school: the suite's shared fixture already has a
    // reminder queued by earlier tests, so its dedup key would suppress a new one.
    const hs = (await root(
      `insert into public.schools (name, slug, school_type, status)
       values ($1, $2, 'primary', 'active') returning id`,
      [`Healthy ${sfx}`, `hlth-${sfx}`])).rows[0].id;
    await root(
      `insert into public.school_settings (school_id, currency, admission_number_prefix)
       values ($1, 'TZS', 'ADM')`, [hs]);
    await root(
      `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
       values ($1, '2026', '2026-01-01', '2026-12-31', true)`, [hs]);
    const hst = (await root(
      `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
       values ($1, 'Healthy', 'Pupil', 'female', '2018-01-01') returning id`, [hs])).rows[0].id;
    const hg = (await root(
      `insert into public.guardians (school_id, full_name, phone)
       values ($1, 'Healthy Guardian', '+255700000034') returning id`, [hs])).rows[0].id;
    await root(
      `insert into public.student_guardians (school_id, student_id, guardian_id, relationship, active)
       values ($1, $2, $3, 'mother', true)`, [hs, hst, hg]);
    const hy = (await root(
      "select id from public.academic_years where school_id = $1", [hs])).rows[0].id;
    await root(
      `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                    currency, total_amount, issued_on, due_on, status)
       values ($1, $2, $3, $4, 'TZS', 60000, current_date - 5, current_date, 'issued')`,
      [hs, hst, hy, `HLTH-${sfx}`]);
    await root(
      `insert into public.reminder_stages (school_id, name, offset_days, sort_order, is_active)
       values ($1, 'Due today', 0, 1, true)`, [hs]);

    const healthyBefore = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [hs])).rows[0].n;

    // Must complete rather than raise 54000.
    const r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
    assert.equal(typeof r, "object", "the job completed instead of aborting on 54000");
    assert.equal(r.suppressed >= 1, true, "the quota-suppressed reminder is counted");

    // The capped school queued nothing and recorded a suppression.
    const cappedOutbox = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [capped])).rows[0].n;
    assert.equal(cappedOutbox, 0, "no SMS was queued past the allowance");
    const cappedLog = (await root(
      `select status, suppress_reason from public.reminder_log
        where school_id = $1 and dedup_key like '%:quota'`, [capped])).rows;
    assert.equal(cappedLog.length, 1, "the suppression is recorded with its own key");
    assert.match(cappedLog[0].suppress_reason, /message limit/i);

    // The healthy school still got its reminder: this is the regression.
    const healthyAfter = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [hs])).rows[0].n;
    assert.equal(healthyAfter, healthyBefore + 1,
      "a healthy school is served even though another school is at quota");
  });

  test("one school's stage failure does not abort reminders for others (S2-042)", async () => {
    // S2-022 gave run_auto_invoicing and run_late_fees_all a per-school
    // `begin ... exception when others`. run_reminder_generation never got one; its only
    // handler catches 54000, so every other error escaped to the caller and rolled back
    // the reminders that healthier schools had ALREADY queued in the same transaction.
    //
    // The failure used here is reachable through ordinary configuration, not a contrived
    // injection: reminder_stages_template_sms_check demands only
    // `char_length(template_sms) >= 10`, so a template of ten spaces is accepted. Its
    // rendered body then fails message_outbox_body_check (>= 2 chars after btrim) with
    // 23514 -- a school-configured value, no privilege required.
    const sfx = randomUUID().slice(0, 6);
    const mk = async (label, phone) => {
      const s = (await root(
        `insert into public.schools (name, slug, school_type, status)
         values ($1, $2, 'primary', 'active') returning id`,
        [`${label} ${sfx}`, `${label.toLowerCase()}-${sfx}`])).rows[0].id;
      await root(
        `insert into public.school_settings (school_id, currency, admission_number_prefix)
         values ($1, 'TZS', 'ADM')`, [s]);
      const y = (await root(
        `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
         values ($1, '2026', '2026-01-01', '2026-12-31', true) returning id`, [s])).rows[0].id;
      const st = (await root(
        `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
         values ($1, $2, 'Pupil', 'female', '2018-01-01') returning id`, [s, label])).rows[0].id;
      const g = (await root(
        `insert into public.guardians (school_id, full_name, phone)
         values ($1, $2, $3) returning id`, [s, `${label} Guardian`, phone])).rows[0].id;
      await root(
        `insert into public.student_guardians (school_id, student_id, guardian_id, relationship, active)
         values ($1, $2, $3, 'mother', true)`, [s, st, g]);
      await root(
        `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                      currency, total_amount, issued_on, due_on, status)
         values ($1, $2, $3, $4, 'TZS', 45000, current_date - 5, current_date, 'issued')`,
        [s, st, y, `${label.toUpperCase()}-${sfx}`]);
      return s;
    };

    const breaks = await mk("Breaks", "+255700000041");
    const healthy = await mk("Served", "+255700000042");

    // Silence the suite's shared fixture so only these two schools are visited.
    await root("update public.reminder_stages set is_active = false");
    await root(
      `insert into public.reminder_stages (school_id, name, offset_days, sort_order, is_active)
       values ($1, 'Due today', 0, 1, true)`, [healthy]);
    // Ten spaces: accepted by the template check, unusable once rendered.
    await root(
      `insert into public.reminder_stages (school_id, name, offset_days, sort_order, is_active, template_sms)
       values ($1, 'Blank template', 0, 1, true, '          ')`, [breaks]);

    const count = async (s) => (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [s])).rows[0].n;
    const before = await count(healthy);

    await root("savepoint s2042");
    let r;
    try {
      r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
    } finally {
      await root("release savepoint s2042");
    }

    // The whole point: the job returns instead of raising.
    assert.equal(typeof r, "object", "one school's bad template must not abort the job");
    assert.equal(r.failed >= 1, true, "the failed stage is counted and reported");
    assert.equal((await count(healthy)), before + 1,
      "the healthy school's reminder survives another school's failure");
    assert.equal((await count(breaks)), 0, "the failing school queues nothing");
  });


  test("a lost allowance race leaves no false 'queued' reminder in the history (S2-045)", async () => {
    // The claim is taken BEFORE the outbox insert (S2-018's ordering, which must not
    // change). When guard_sms_limit() then raises 54000, the handler used to only count
    // the suppression, leaving the claimed row at status 'queued' for a message that was
    // never created. Two consequences: the history (what an operator reads to answer "was
    // this parent reminded?") names a message that does not exist, and the dedup key
    // school:invoice:stage:date stays taken, so every later run that day is 'skipped' and
    // the reminder is never retried.
    //
    // This reproduces the race the function's own comment describes, without needing a
    // second session: consume the allowance so the real trigger raises, and make the
    // pre-check report "available" so execution reaches the guarded insert.
    const sfx = randomUUID().slice(0, 6);
    const s = (await root(
      `insert into public.schools (name, slug, school_type, status)
       values ($1, $2, 'primary', 'active') returning id`,
      [`Race ${sfx}`, `race-${sfx}`])).rows[0].id;
    await root(
      `insert into public.school_settings (school_id, currency, admission_number_prefix)
       values ($1, 'TZS', 'ADM')`, [s]);
    const y = (await root(
      `insert into public.academic_years (school_id, name, starts_on, ends_on, is_current)
       values ($1, '2026', '2026-01-01', '2026-12-31', true) returning id`, [s])).rows[0].id;
    const st = (await root(
      `insert into public.students (school_id, first_name, last_name, gender, date_of_birth)
       values ($1, 'Race', 'Pupil', 'female', '2018-01-01') returning id`, [s])).rows[0].id;
    const g = (await root(
      `insert into public.guardians (school_id, full_name, phone)
       values ($1, 'Race Guardian', '+255700000051') returning id`, [s])).rows[0].id;
    await root(
      `insert into public.student_guardians (school_id, student_id, guardian_id, relationship, active)
       values ($1, $2, $3, 'mother', true)`, [s, st, g]);
    await root(
      `insert into public.invoices (school_id, student_id, academic_year_id, invoice_number,
                                    currency, total_amount, issued_on, due_on, status)
       values ($1, $2, $3, $4, 'TZS', 90000, current_date - 5, current_date, 'issued')`,
      [s, st, y, `RACE-${sfx}`]);

    // Silence every other school so only this one is visited.
    await root("update public.reminder_stages set is_active = false");
    await root(
      `insert into public.reminder_stages (school_id, name, offset_days, sort_order, is_active)
       values ($1, 'Due today', 0, 1, true)`, [s]);

    // Consume the whole monthly allowance with an unrelated queued message.
    const max = (await root("select (public._plan_internal($1)).max_sms_per_month m", [s])).rows[0].m;
    await root(
      `insert into public.sms_monthly_usage (school_id, usage_month, reserved)
       values ($1, date_trunc('month', current_date)::date, $2)`, [s, max]);

    // Make the pre-check report "available" so the run reaches the guarded insert and the
    // real trigger raises 54000 — exactly the overtake the comment describes. The original
    // definition is saved and restored in `finally`, because this suite's later tests assert
    // on _sms_quota_available's real behaviour.
    const originalFn = (await root(
      `select pg_get_functiondef(p.oid) d from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = '_sms_quota_available'`)).rows[0].d;

    await root("savepoint s2045");
    let r;
    try {
      await root(
        `create or replace function public._sms_quota_available(p_school uuid) returns boolean
         language sql set search_path = '' as $$ select true $$`);
      r = (await asWorker("select public.run_reminder_generation() r")).rows[0].r;
      // Keep the job's effects: the assertions read them. Committed into the suite's
      // enclosing transaction, so it still rolls back with everything else.
      await root("release savepoint s2045");
    } catch (e) {
      await root("rollback to savepoint s2045");
      throw e;
    } finally {
      await root(originalFn);
    }

    // The run must still be contained (S2-042) and must count the suppression.
    assert.equal(typeof r, "object", "the quota race must not abort the job");
    assert.equal(r.queued, 0, "nothing was actually queued");
    assert.equal(r.suppressed >= 1, true, "the suppression is counted");

    // THE REGRESSION: no row may claim to be queued for a message that does not exist.
    const claimed = (await root(
      "select count(*)::int n from public.reminder_log where school_id = $1 and status = 'queued'", [s])).rows[0].n;
    const queuedMessages = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [s])).rows[0].n;
    assert.equal(claimed, 0, "the history must not record a reminder that was never queued");
    assert.equal(queuedMessages, 0);

    // And the day's dedup key must be released, so a later run can still retry.
    const suppressed = (await root(
      `select status, suppress_reason from public.reminder_log
        where school_id = $1 and dedup_key like '%:quota'`, [s])).rows;
    assert.equal(suppressed.length, 1, "the suppression is recorded with the :quota key");
    assert.match(suppressed[0].suppress_reason, /message limit/i);
    assert.equal(suppressed[0].status, "suppressed");
  });

  test("_sms_quota_available gates the allowance and is worker-only", async () => {
    const open = (await root("select public._sms_quota_available($1) a", [school])).rows[0].a;
    assert.equal(open, true, "a school within its allowance reports available");

    const priv = (await root(
      `select has_function_privilege('anon', p.oid, 'execute') anon_exec,
              has_function_privilege('authenticated', p.oid, 'execute') auth_exec,
              has_function_privilege('maintenance_service', p.oid, 'execute') maint_exec
         from pg_proc p where p.oid = 'public._sms_quota_available(uuid)'::regprocedure`)).rows[0];
    assert.equal(priv.anon_exec, false, "anon must not execute the quota helper");
    assert.equal(priv.auth_exec, false, "authenticated must not execute the quota helper");
    assert.equal(priv.maint_exec, true, "the reminder worker keeps its grant");
  });

  test("a suppressed record can coexist with a queued one for the same key (S2-020)", async () => {
    // The suppression branch is reachable only when a payment commits BETWEEN two
    // statements of the same function call, which cannot be forced without a test
    // hook. What CAN be proven here is the part most likely to be wrong: the
    // ':<status>' suffix on dedup_key. reminder_log is UNIQUE(school_id,
    // dedup_key), so sharing a key would let a suppression permanently block a
    // later real reminder for the same invoice/stage/day.
    const base = `${school}:${invoice}:${stage}:${new Date().toISOString().slice(0, 10)}`;
    await root(
      `insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                        guardian_id, student_id, channel, status, dedup_key,
                                        amount, balance, due_date, suppress_reason)
       values ($1, $2, $3, 'Due today', $4, $5, 'sms', 'suppressed', $6, '80000', '0',
               current_date, 'Invoice fully paid or voided before the reminder was sent')
       on conflict (school_id, dedup_key) do nothing`,
      [school, invoice, stage, guardian, student, `${base}:suppressed`]);

    const rows = (await root(
      `select status, dedup_key from public.reminder_log
        where school_id = $1 and (dedup_key = $2 or dedup_key = $3)
        order by status`, [school, base, `${base}:suppressed`])).rows;
    assert.equal(rows.length, 2, "the queued row and the suppressed row coexist");
    assert.deepEqual(rows.map((r) => r.status), ["queued", "suppressed"],
      "a suppression does not shadow the real reminder");

    // The suppression is recorded with a reason and no outbox message.
    const outbox = (await root(
      "select count(*)::int n from public.message_outbox where school_id = $1", [school])).rows[0].n;
    assert.equal(outbox, 1, "a suppressed reminder queues no SMS");
    // Idempotent: replaying the same suppression is a no-op, not a 23505.
    await root(
      `insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                        guardian_id, student_id, channel, status, dedup_key)
       values ($1, $2, $3, 'Due today', $4, $5, 'sms', 'suppressed', $6)
       on conflict (school_id, dedup_key) do nothing`,
      [school, invoice, stage, guardian, student, `${base}:suppressed`]);
    const again = (await root(
      "select count(*)::int n from public.reminder_log where school_id = $1 and dedup_key = $2",
      [school, `${base}:suppressed`])).rows[0].n;
    assert.equal(again, 1, "the suppression claim is idempotent");
  });

  test("the function stays SECURITY DEFINER and is not executable by anon", async () => {
    const r = (await root(
      `select p.prosecdef,
              has_function_privilege('anon', p.oid, 'execute') as anon_exec,
              has_function_privilege('maintenance_service', p.oid, 'execute') as maint_exec
         from pg_proc p
        where p.oid = 'public.run_reminder_generation()'::regprocedure`)).rows[0];
    assert.equal(r.prosecdef, true);
    assert.equal(r.anon_exec, false, "anon must not execute the job");
    assert.equal(r.maint_exec, true, "maintenance_service keeps its grant");
  });
});
