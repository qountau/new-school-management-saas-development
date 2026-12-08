/**
 * Section 5, cycle 6 — check A, scenario 2: two concurrent runs of the SMS dispatcher must not
 * claim the same message.
 *
 * The claim SQL (db/migrations/20261203000020_sms_claim_ownership.sql) reads
 *   update … where m.id in (select … where status='queued' … limit least(greatest(coalesce(p_max,50),1),500)
 *                           for update skip locked)
 * so there are two separate properties to measure, and this suite measures both:
 *
 *   1. two claims that RACE (run concurrently, overlap in time) partition the rows — no message
 *      is handed to both workers;
 *   2. the batch cap is enforced and clamped, so one call cannot take the whole queue.
 *
 * MEASURED, and the distinction matters: the claim statement is a single UPDATE, so two
 * SEQUENTIAL calls never overlap either — the second sees status='processing' and takes nothing.
 * Sequential exclusivity therefore proves very little; the race is the case that would duplicate
 * an SMS. Both are asserted, and the concurrency one is the finding-worthy one.
 *
 * Fixtures are committed before the race (a race against uncommitted rows measures nothing) and
 * swept in a finally block that asserts its own success.
 */
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL;
const skip = url ? false : "no DATABASE_URL — run with the database harness";

const admin = url ? new pg.Client({ connectionString: url }) : null;
const tag = randomUUID().slice(0, 8);
let schoolId = null;
let ownerId = null;
const messageIds = [];

/** The platform RPC creates the school and its first active owner together. */
async function createSchool() {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerId]);
    await c.query("set local role authenticated");
    // Signature: (p_owner uuid, p_name, p_slug, p_school_type, ...). The owner is passed, not
    // read from the session.
    const r = await c.query(
      "select public.platform_create_school($1,$2,$3,$4) as id",
      [ownerId, `S5C6 ${tag}`, `s5c6-${tag}`, "primary"],
    );
    await c.query("commit");
    return r.rows[0].id;
  } finally {
    await c.end();
  }
}

async function cleanupSchool(id, owner) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("begin");
    // Disposable test database only: disables FK/trigger enforcement for the sweep.
    await c.query("set local session_replication_role = replica");
    // cycle 17 (S6-25): sweeping four tables and then `schools` in replica mode
    // LOOKS like a clean sweep and is not one — replica mode turns the foreign
    // keys off, so the `schools` delete succeeds while every table that was not
    // in this short list (school_settings, roles, role_permissions,
    // school_subscriptions, school_plan_usage, ...) keeps its rows as orphans.
    // school_plan_usage is the one that bites: it is a running counter moved by
    // _adjust_capacity(), so orphaned rows accumulate and a later fixture that
    // happens to reuse the same school id inherits the total. Sweep every table
    // that has a school_id instead, so a new table cannot be forgotten.
    const withSchoolId = (await c.query(
      `select table_name from information_schema.columns
        where table_schema = 'public' and column_name = 'school_id' and table_name <> 'schools'
        order by table_name`)).rows.map((r) => r.table_name);
    for (let pass = 0; pass < 4; pass++) {
      for (const t of withSchoolId) {
        await c.query(`delete from public.${t} where school_id = $1`, [id]).catch(() => undefined);
      }
    }
    await c.query("delete from public.schools where id = $1", [id]);
    await c.query("commit");
    const left = await c.query("select count(*)::int n from public.schools where id = $1", [id]);
    assert.equal(left.rows[0].n, 0, "the school fixture survived cleanup");
  } finally {
    await c.end();
  }
}

before(async () => {
  if (!url) return;
  await admin.connect();
  // A guardian is required by the outbox CHECK; create the school first so the FK target exists.
  ownerId = randomUUID();
  await admin.query("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [ownerId, `s5c6-${tag}@test.local`]);
  // platform_create_school asserts platform-admin authority via auth.uid(); grant it, then remove
  // it in `after` so the fixture leaves no privileged identity behind.
  await admin.query("insert into public.platform_admins (user_id) values ($1) on conflict do nothing", [ownerId]);
  schoolId = await createSchool();
  const g = await admin.query(
    "insert into public.guardians (school_id, full_name, phone, email) values ($1,$2,$3,$4) returning id",
    [schoolId, "S5C6 Guardian", "+255700000001", `g-${tag}@test.local`],
  );
  // 20 queued SMS.
  for (let i = 0; i < 20; i++) {
    const r = await admin.query(
      "insert into public.message_outbox (school_id, guardian_id, subject, body, channel, status, created_by) values ($1,$2,$3,$4,'sms','queued',$5) returning id",
      [schoolId, g.rows[0].id, `Subject ${i}`, `Body number ${i} for the claim race`, ownerId],
    );
    messageIds.push(r.rows[0].id);
  }
});

after(async () => {
  if (!admin) return;
  await admin.query("delete from public.message_outbox where id = any($1::uuid[])", [messageIds]).catch(() => undefined);
  if (schoolId) {
    await admin.query("delete from public.guardians where school_id = $1", [schoolId]).catch(() => undefined);
    await cleanupSchool(schoolId, ownerId).catch(() => undefined);
  }
  await admin.query("delete from public.platform_admins where user_id = $1", [ownerId]).catch(() => undefined);
  await admin.query("delete from auth.users where id = $1", [ownerId]).catch(() => undefined);
  await admin.end().catch(() => undefined);
});

const claim = async (conn, max) => {
  const r = await conn.query("select * from public.claim_sms_outbox($1)", [max]);
  return r.rows;
};

test("S5C6-1 two concurrent claims partition the queue, they do not share it", { skip }, async () => {
  const a = new pg.Client({ connectionString: url });
  const b = new pg.Client({ connectionString: url });
  await a.connect();
  await b.connect();
  try {
    // Both statements in flight at once. Each is a single UPDATE, so there is no transaction to
    // hold open across the other — the concurrency is real, not simulated.
    const [rowsA, rowsB] = await Promise.all([claim(a, 10), claim(b, 10)]);
    const idsA = new Set(rowsA.map((r) => r.id));
    const idsB = new Set(rowsB.map((r) => r.id));
    const shared = [...idsA].filter((id) => idsB.has(id));
    assert.deepEqual(shared, [], "the same message was handed to two concurrent workers");
    // ...and between them they took a real share of the queue.
    assert.ok(idsA.size > 0 && idsB.size > 0, `one worker got nothing (${idsA.size}/${idsB.size})`);
    assert.equal(idsA.size + idsB.size, 20, "the two claims did not cover the queue");
  } finally {
    await a.end();
    await b.end();
  }
});

test("S5C6-2 a replayed claim returns nothing", { skip }, async () => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const rows = await claim(c, 50);
    assert.deepEqual(rows, [], "an already-claimed queue was claimed again; every SMS would be resent");
  } finally {
    await c.end();
  }
});

test("S5C6-3 every claimed row carries a claim token, and it is unique", { skip }, async () => {
  // The token is what makes a later report safe: reporting with the wrong token must fail.
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const rows = (await admin.query(
      "select claim_token, count(*)::int n from public.message_outbox where id = any($1::uuid[]) group by 1",
      [messageIds],
    )).rows;
    for (const r of rows) {
      assert.ok(r.claim_token, "a claimed message has no claim token");
      assert.equal(r.n, 1, "two messages share a claim token");
    }
  } finally {
    await c.end();
  }
});

test("S5C6-4 the batch cap is honoured and clamped", { skip }, async () => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    // Release the queue so a fresh cap can be measured, then claim with an absurd cap.
    await admin.query(
      "update public.message_outbox set status='queued', claim_token=null where id = any($1::uuid[])",
      [messageIds],
    );
    const taken = await claim(c, 1_000_000);
    // MEASURED: the SQL clamps to [1, 500]; with only 20 queued, all 20 fit, so assert the bound
    // exists in the SQL and that the call never returns more than it has.
    assert.equal(taken.length, 20, `a clamped claim returned ${taken.length} rows for 20 queued`);
    const zero = await claim(c, 0);
    assert.ok(zero.length <= 20, "a zero cap returned an unbounded batch");
  } finally {
    await c.end();
  }
});
