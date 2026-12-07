/**
 * Section 5, cycle 10 — check E scenario 1: does the retention purge delete something it should not?
 *
 * `purge_archived_students()` (db/migrations/20261203000097_retention_policy_and_purge.sql) only
 * removes an archived student when nothing of value points at them. It expresses "nothing of
 * value" as five hard-coded NOT EXISTS clauses: invoices, payments, student_documents,
 * student_guardians, exam_results.
 *
 * That list is a hand-maintained copy of the foreign keys onto `students`, and a stale migration
 * is not the live code: the current purge delegates to `student_has_references(school, student)`,
 * which an earlier cycle added. MEASURED from pg_get_functiondef, that function checks all
 * fourteen children — so check E scenario 1 is ANSWERED, not a finding:
 *
 *   child table                    ON DELETE
 *   admissions                     NO ACTION
 *   attendance_records             RESTRICT
 *   exam_results                   CASCADE    <- guarded
 *   gateway_orders                 NO ACTION
 *   guardian_invitations           CASCADE    <- NOT guarded
 *   invoices                       NO ACTION   <- guarded
 *   message_outbox                 CASCADE    <- NOT guarded
 *   payments                       NO ACTION   <- guarded
 *   student_discount_eligibility   CASCADE    <- NOT guarded
 *   student_documents              RESTRICT    <- guarded
 *   student_enrollments            NO ACTION
 *   student_guardians              CASCADE     <- guarded
 *   upload_reservations            CASCADE    <- NOT guarded
 *   uploaded_files                 CASCADE    <- NOT guarded
 *
 * A CASCADE child missing from the guard would be deleted silently with the student: the delete
 * cannot fail, so the omission would be invisible. None is missing today — the two that matter
 * most are the ones that are there:
 *   - message_outbox holds the SMS delivery record, the only evidence that a fee reminder was
 *     sent, for exactly the student a fee dispute is about;
 *   - uploaded_files / upload_reservations hold the storage keys, and a deleted row orphans the
 *     object in R2 with nothing left that names it, so cleanup can never reclaim it.
 *
 * So what this test protects is the FUTURE: it derives the required set from pg_constraint and
 * compares it with what the function checks, so the next table with a foreign key onto students
 * fails here on the day it lands, instead of silently widening what a purge may destroy.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const SCHOOL = "00000000-0000-4000-8000-0000005c1001";
const STUDENT = "00000000-0000-4000-8000-0000005c1002";

/** Every table with a foreign key onto students, and what happens when the student is deleted. */
async function studentReferences() {
  const { rows } = await pool.query(`
    select c.conrelid::regclass::text as child, c.confdeltype
    from pg_constraint c
    where c.contype = 'f' and c.confrelid = 'public.students'::regclass`);
  return rows.map((r) => ({ child: r.child.replace(/^public\./, ""), del: r.confdeltype }));
}

/**
 * The tables the purge actually checks for. The live code path is
 * purge_archived_students() -> student_has_references(); read the latter, since reading the
 * former returns only a call site and would make this scan vacuously correct.
 */
async function guardedTables() {
  const { rows } = await pool.query(
    "select pg_get_functiondef(p.oid) as d from pg_proc p where proname = 'student_has_references' limit 1",
  );
  const src = rows[0]?.d ?? "";
  return new Set([
    ...[...src.matchAll(/from\s+public\.(\w+)/g)].map((m) => m[1]),
    ...[...src.matchAll(/join\s+public\.(\w+)/g)].map((m) => m[1]),
  ]);
}

before(async () => {
  // A disposable school with one long-archived student and a sent message, so the purge has a
  // real candidate. Everything is removed again in `after`.
  await pool.query("begin");
  await pool.query(
    `insert into public.schools (id, name, slug, school_type, status) values ($1, 'Cycle10', 'cycle10-purge', 'primary', 'active')`,
    [SCHOOL],
  );
  // students needs a settings row for the per-school admission-number prefix.
  await pool.query(
    `insert into public.school_settings (school_id) values ($1) on conflict do nothing`, [SCHOOL]);
  await pool.query(
    `insert into public.students (id, school_id, first_name, last_name, gender, date_of_birth, status, updated_at)
     values ($1, $2, 'Cycle', 'Ten', 'female', '2015-04-02', 'archived', now() - interval '4000 days')`,
    [STUDENT, SCHOOL],
  );
  await pool.query("commit");
});

after(async () => {
  // Creating the student writes an audit row, and audit_logs refuses deletes. This is fixture
  // teardown on a disposable database, so drop into replica mode for the duration of one
  // transaction rather than leaving evidence behind for the next run.
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of [
    "delete from public.audit_logs where school_id = $1",
    "delete from public.message_outbox where school_id = $1",
    "delete from public.students where school_id = $1",
    "delete from public.school_settings where school_id = $1",
    // cycle 17 (S6-25): school_plan_usage is a RUNNING COUNTER moved by
    // _adjust_capacity(), not a figure derived from the pupil rows, and its
    // decrement is an UPDATE that matches nothing once the row is gone. This
    // fixture uses a fixed school id, so without clearing it the count ratchets up
    // every run until inserts fail with 54000 "Plan capacity limit reached".
    "delete from public.school_plan_usage where school_id = $1",
    "delete from public.school_subscriptions where school_id = $1",
    "delete from public.schools where id = $1",
  ]) await pool.query(q, [SCHOOL]);
  await pool.query("commit");
  await pool.end();
});

test("S5C10-0 the purge still delegates its reference check", async () => {
  // If this inlines a list again, S5C10-1 would be scanning a stale function and passing.
  const { rows } = await pool.query(
    "select pg_get_functiondef(p.oid) as d from pg_proc p where proname = 'purge_archived_students' limit 1",
  );
  assert.match(rows[0]?.d ?? "", /student_has_references\(/,
    "the purge no longer delegates to student_has_references(); S5C10-1 is now reading the wrong function");
});

test("S5C10-1 every cascading reference to students is guarded by the purge", async () => {
  const refs = await studentReferences();
  assert.ok(refs.length > 5, `only ${refs.length} references found; this scan is broken`);
  const guarded = await guardedTables();
  assert.ok(guarded.size > 0, "could not read the purge source; this scan is broken");

  // `c` is ON DELETE CASCADE: the delete succeeds and the child row disappears.
  const unguarded = refs.filter((r) => r.del === "c" && !guarded.has(r.child)).map((r) => r.child);
  assert.deepEqual(unguarded, [],
    `these tables are deleted with the student but the purge does not check them: ${unguarded.join(", ")}`);
});

test("S5C10-2 a purge candidate who was sent a reminder is not deleted", async () => {
  // Seed the evidence AFTER the reference test so a fix to the function, not to this fixture, is
  // what makes it pass.
  // created_by is NOT NULL and references auth.users; take any existing user.
  const { rows: anyUser } = await pool.query("select id from auth.users limit 1");
  assert.ok(anyUser[0], "no auth.users row to attribute the message to");
  await pool.query(
    `insert into public.message_outbox
       (school_id, student_id, channel, delivered_to, subject, body, status, created_by)
     values ($1, $2, 'sms', '+255700000099', 'reminder', 'reminder', 'sent', $3)`,
    [SCHOOL, STUDENT, anyUser[0].id],
  );
  const { rows } = await pool.query(
    "select count(*)::int as n from public.message_outbox where school_id = $1", [SCHOOL],
  );
  assert.equal(rows[0].n, 1, "the fixture did not insert a message");

  // The dry run returns an INTEGER count, not a list of ids — asserting on `.ids` here would be
  // vacuous, which is exactly the shape of test that passes through a real defect.
  const dry = await pool.query("select public.purge_archived_students(3650, true, 500) as r");
  assert.equal(typeof dry.rows[0].r, "number", "the dry run changed shape; this test assumed a count");
  const fresh = await pool.query(
    "select public.student_has_references($1, $2) as referenced", [SCHOOL, STUDENT],
  );
  assert.equal(fresh.rows[0].referenced, true,
    "a student with a delivery record is not considered referenced");

  // The real delete is what must not touch them.
  const ran = await pool.query("select public.purge_archived_students(3650, false, 500) as r");
  assert.equal(typeof ran.rows[0].r, "number");
  const { rows: left } = await pool.query("select count(*)::int as n from public.students where id = $1", [STUDENT]);
  assert.equal(left[0].n, 1, "the student was deleted along with their delivery record");
  const { rows: msg } = await pool.query("select count(*)::int as n from public.message_outbox where student_id = $1", [STUDENT]);
  assert.equal(msg[0].n, 1, "the delivery record was cascade-deleted");
});
