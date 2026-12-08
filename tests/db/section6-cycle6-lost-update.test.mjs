/**
 * Section 6, cycle 6 — finding S6-10, required regression scenario 1.
 *
 * "Two authorized users concurrently edit the same workflow; no silent lost update."
 *
 * MEASURED before the fix, through the sanctioned write path: two staff members load the same
 * student's form; A corrects the address and saves; B, whose form predates A's save, corrects a
 * misspelt surname and saves. Result: `{first_name:'Orig', last_name:'Ndosi', address:null}` — A's
 * address is gone, with no warning to either user. `update_student()` wrote every column from the
 * submitted form, so the second save overwrote fields its form never touched.
 *
 * The fix states the version the form was loaded from and refuses the write if the row moved.
 * 40001 is deliberate: it is serialization_failure, which every layer already understands as "retry
 * against fresh data", not as a validation error the user should fix by editing a field.
 *
 * Scope note: `editStudentAction` is exported but not wired to a page yet, so this defect is
 * LATENT rather than reachable today. It is fixed now because the RPC is the sanctioned write path
 * and the form is one JSX line away from being attached.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../storage/register.mjs";
import pg from "pg";

// max: 10 keeps room for a held connection plus the helper reads; a test that holds one while
// asking the pool for another must never be able to wait on itself.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
const SCHOOL = "00000000-0000-4000-8000-0000006e0001";
const USER = "00000000-0000-4000-8000-0000006e0003";
const ROLE = "00000000-0000-4000-8000-0000006e0004";
const STUDENT = "00000000-0000-4000-8000-0000006e0002";

/**
 * Call the real RPC as an authorized user, with or without a version.
 *
 * The RPC checks has_permission(), which resolves through auth.uid(). That is the point of the
 * function — the check is not bypassable — so the fixture has to be a real member with a real role,
 * not something the test can shortcut.
 */
const asUser = async (db) => {
  await db.query("select set_config('request.jwt.claim.sub', $1, true)", [USER]);
};
const update = (db, fields, expected) =>
  db.query("select public.update_student($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [
    STUDENT, fields.first_name ?? "Orig", "", fields.last_name ?? "Name", "female", "2015-01-01",
    "", fields.address ?? null, "", expected ?? null,
  ]);

before(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'LU','s6-lu','primary','active')`, [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1) on conflict do nothing`, [SCHOOL]);
  // A real membership with a real role that holds students.update.
  await pool.query(`insert into auth.users (id, email) values ($1, 's6-lu@example.invalid') on conflict do nothing`, [USER]);
  await pool.query(
    `insert into public.roles (id, school_id, key, name) values ($1,$2,'s6_admin','S6 admin') on conflict do nothing`,
    [ROLE, SCHOOL]);
  await pool.query(
    `insert into public.role_permissions (school_id, role_id, permission_id)
     select $1, $2, p.id from public.permissions p where p.key = 'students.update'
     on conflict do nothing`, [SCHOOL, ROLE]);
  const { rows: mem } = await pool.query(
    `insert into public.school_memberships (school_id, user_id, status) values ($1,$2,'active') returning id`,
    [SCHOOL, USER]);
  await pool.query(`insert into public.membership_roles (school_id, membership_id, role_id) values ($1,$2,$3)`,
    [SCHOOL, mem[0].id, ROLE]);
  await pool.query(
    `insert into public.students (id,school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,$2,'Orig','Name','female','2015-01-01','active','LU1')`, [STUDENT, SCHOOL]);
  await pool.query("commit");
});

after(async () => {
  await pool.query("begin");
  await pool.query("set local session_replication_role = replica");
  for (const q of [
    "delete from public.audit_logs where school_id = $1",
    "delete from public.students where school_id = $1",
    "delete from public.school_settings where school_id = $1",
    "delete from public.membership_roles where school_id = $1",
    "delete from public.school_memberships where school_id = $1",
    "delete from public.role_permissions where school_id = $1",
    "delete from public.roles where school_id = $1",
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

const read = async (db = pool) =>
  (await db.query("select first_name, last_name, address, updated_at from public.students where id = $1", [STUDENT])).rows[0];

test("S6C6-1 a save from a stale form is refused with 40001, not silently applied", async () => {
  // Both forms load the same version.
  const c = await pool.connect();
  await c.query("begin");
  await asUser(c);
  const loaded = await read(c);
  const versionA = loaded.updated_at;
  const versionB = loaded.updated_at;

  // A saves an address.
  await update(c, { address: "Kinondoni" }, versionA);

  // B's form is now stale. Its save must not overwrite A's address.
  //
  // A expected failure aborts the surrounding transaction (25P02 for every later statement), so the
  // assertion runs inside a savepoint and rolls back to it. That is the same mechanism the
  // application gets for free from one request per transaction.
  await c.query("savepoint stale_save");
  await assert.rejects(
    () => update(c, { last_name: "Ndosi", address: "Ilala" }, versionB),
    (e) => e.code === "40001",
    "a stale save was accepted — this is the lost update",
  );
  await c.query("rollback to savepoint stale_save");

  const after = await read(c);
  assert.equal(after.address, "Kinondoni", "A's address did not survive B's stale save");
  assert.equal(after.last_name, "Name", "B's stale surname was applied anyway");
  await c.query("commit");
  c.release();
});

test("S6C6-2 a version round-tripped through a JavaScript Date still matches", async () => {
  // The form receives the version as a timestamp and renders it into a hidden field. That round
  // trip goes through `Date`, which is millisecond precision, while timestamptz stores
  // microseconds — so a naive equality check refuses EVERY save. This test exists because the
  // first version of the fix did exactly that and the very first, uncontended save was refused.
  const c = await pool.connect();
  try {
    await c.query("begin"); await asUser(c);
    const before = await read(c);
    const asJsDate = new Date(before.updated_at);
    await update(c, { last_name: "Roundtrip" }, asJsDate.toISOString());
    assert.equal((await read(c)).last_name, "Roundtrip", "a millisecond-precision version was refused");
    await c.query("commit");
  } finally { c.release(); }
});

test("S6C6-2b a save that submits every field preserves them", async () => {
  // `update_student` is a FULL-ROW write: the edit form always posts every field, so a caller that
  // omits `address` is asking for it to be cleared — that is the contract, not a bug. What the
  // version check protects is the case where the caller's form was loaded before someone else's
  // save; it does not merge per-field, and it should not try to guess which of two humans' edits
  // wins for a field they both submitted.
  const c = await pool.connect();
  try {
    await c.query("begin"); await asUser(c);
    const v0 = (await read(c)).updated_at;
    await update(c, { last_name: "Ndosi", address: "Kinondoni" }, v0);
    const after = await read(c);
    assert.equal(after.last_name, "Ndosi");
    assert.equal(after.address, "Kinondoni");

    // A second save from the version just returned succeeds and keeps both values.
    const v1 = after.updated_at;
    await update(c, { last_name: "Ndosi", address: "Kinondoni" }, v1);
    const again = await read(c);
    assert.equal(again.last_name, "Ndosi");
    assert.equal(again.address, "Kinondoni");
    await c.query("commit");
  } finally { c.release(); }
});

test("S6C6-3 the version advances on every write, so a second stale save is caught too", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin"); await asUser(c);
    // Compare as TEXT, not as a JS Date. `pg` parses timestamptz into a Date, which is millisecond
    // precision, and two back-to-back writes land in the same millisecond — so String(Date) on both
    // is identical even when the column advanced by microseconds. (This assertion failed for that
    // reason against correct code; the fix is to read the column at full precision.)
    const asText = async (db) =>
      (await db.query("select updated_at::text as t from public.students where id = $1", [STUDENT])).rows[0].t;
    const v1 = await asText(c);
    const v2 = (await c.query("select public.update_student($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)::text as t",
      [STUDENT, "Orig", "", "Name", "female", "2015-01-01", "", "Ilala", "", v1])).rows[0].t;
    // clock_timestamp() advances within a transaction; the transaction-start time would not.
    assert.ok(v2 > v1, `updated_at did not advance on write (${v1} -> ${v2}); the version is not a version`);
    const v1Date = new Date(v1);
    // v1 is now stale, and stays stale.
    await c.query("savepoint stale_again");
    await assert.rejects(() => update(c, { address: "Kariakoo" }, v1Date), (e) => e.code === "40001");
    await c.query("rollback to savepoint stale_again");
    await c.query("commit");
  } finally { c.release(); }
});

test("S6C6-4 a caller that states no version keeps working, deliberately", async () => {
  // Status changes and other RPC paths never render a form, so they have no version to state.
  // Refusing them would be a regression, not a fix.
  const c = await pool.connect();
  try {
    await c.query("begin"); await asUser(c);
    await update(c, { address: "Kariakoo" }, null);
    assert.equal((await read(c)).address, "Kariakoo");
    await c.query("commit");
  } finally { c.release(); }

});

test("S6C6-5 the refusal does not depend on timing", async () => {
  // Two connections, A commits first, B then writes with the pre-A version. This is the real
  // ordering; the sequential test above only proves the WHERE clause exists.
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query("begin"); await asUser(a);
    await b.query("begin"); await asUser(b);
    const v = (await read(a)).updated_at;
    await a.query("select public.update_student($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [STUDENT, "Orig", "", "Name", "female", "2015-01-01", "", "Msasani", "", v]);
    await a.query("commit");
    await b.query("savepoint stale_b");
    await assert.rejects(
      () => b.query("select public.update_student($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [STUDENT, "Orig", "", "Name", "female", "2015-01-01", "", "Sinza", "", v]),
      (e) => e.code === "40001");
    await b.query("rollback to savepoint stale_b");
    assert.equal((await read(a)).address, "Msasani");
    await a.query("commit");
    await b.query("rollback");
  } finally {
    a.release();
    b.release();
  }
});
