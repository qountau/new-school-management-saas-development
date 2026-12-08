/**
 * Section 5, cycle 8 — required regression scenario 3: a crash AFTER an external side effect and
 * BEFORE the outcome is recorded must not cause a second send.
 *
 * The SMS dispatcher's ordering is:
 *   claim (status='processing', claim_token)
 *   → begin_sms_delivery  (sets delivery_started_at)   ← immediately before the provider call
 *   → provider send
 *   → report outcome
 *
 * A worker killed between `begin_sms_delivery` and `report` leaves a row whose provider call may
 * or may not have happened. `recover_stale_sms()` must therefore split on `delivery_started_at`:
 *
 *   claimed, never started   → 'queued'   safe to retry, nothing was sent
 *   started, no outcome      → 'ambiguous' NEVER retried; a human reconciles it
 *
 * MEASURED here both ways. The `ambiguous` branch is the one this scenario exists for — the
 * existing dispatch suite covers the queued and attempt-cap branches but not this one — and the
 * consequence of getting it wrong is a parent receiving the same message twice, which is not
 * recoverable after the fact.
 *
 * This is a database-level test: it drives the real functions, not the client wrapper. The
 * provider is never called.
 */
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL;
const skip = url ? false : "no DATABASE_URL — run with the database harness";
const tag = randomUUID().slice(0, 8);
let admin;
let schoolId;
let userId;

before(async () => {
  if (!url) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  userId = randomUUID();
  await admin.query("insert into auth.users (id, email) values ($1,$2)", [userId, `s5c8-${tag}@test.local`]);
  const stamp = Date.now();
  schoolId = (await admin.query(
    "insert into public.schools (name, slug, school_type, country_code, status, created_by) values ($1,$2,'primary','TZ','active',$3) returning id",
    [`S5C8 ${stamp}`, `s5c8-${stamp}`, userId],
  )).rows[0].id;
});

after(async () => {
  if (!admin) return;
  await admin.query("set session_replication_role = replica").catch(() => undefined);
  await admin.query("delete from public.message_outbox where school_id=$1", [schoolId]).catch(() => undefined);
  await admin.query("delete from public.guardians where school_id=$1", [schoolId]).catch(() => undefined);
  await admin.query("delete from public.schools where id=$1", [schoolId]).catch(() => undefined);
  await admin.query("set session_replication_role = origin").catch(() => undefined);
  await admin.query("delete from auth.users where id=$1", [userId]).catch(() => undefined);
  await admin.end().catch(() => undefined);
});

/** A message already claimed by a worker, with the given delivery state. */
async function stuck({ started, attempts = 1 }) {
  const g = (await admin.query(
    "insert into public.guardians (school_id, full_name, phone) values ($1,$2,$3) returning id",
    [schoolId, "S5C8 Guardian", "+255700000009"],
  )).rows[0].id;
  const id = (await admin.query(
    `insert into public.message_outbox
       (school_id, guardian_id, subject, body, channel, status, created_by, attempts, claimed_at, delivery_started_at)
     values ($1,$2,'Subject','Body for the interrupted send probe','sms','processing',$3,$4, now() - interval '40 minutes', $5)
     returning id`,
    [schoolId, g, userId, attempts, started ? new Date() : null],
  )).rows[0].id;
  return id;
}

test("S5C8-1 a claim that never reached the provider is safely re-queued", { skip }, async () => {
  const id = await stuck({ started: false });
  const n = (await admin.query("select public.recover_stale_sms(30,3) n")).rows[0].n;
  assert.ok(n >= 1);
  const row = (await admin.query("select status, claimed_at from public.message_outbox where id=$1", [id])).rows[0];
  assert.equal(row.status, "queued", "a message that was never sent was not re-queued");
  assert.equal(row.claimed_at, null);
});

test("S5C8-2 a claim that reached the provider is NOT re-queued", { skip }, async () => {
  const id = await stuck({ started: true });
  await admin.query("select public.recover_stale_sms(30,3)");
  const row = (await admin.query("select status, claim_token, error_note from public.message_outbox where id=$1", [id])).rows[0];
  // The whole point: an interrupted send is ambiguous, and re-queueing it sends the message twice.
  assert.equal(row.status, "ambiguous",
    `a message interrupted mid-send was set to '${row.status}'; 'queued' would re-send it`);
  assert.match(row.error_note, /interrupted after provider attempt began/i,
    "the row does not explain why it needs a human");
  assert.equal(row.claim_token, null, "the dead worker's claim token still looks valid");
});

test("S5C8-3 an ambiguous row is never picked up by the claim again", { skip }, async () => {
  // Belt and braces: recover_stale_sms runs first in every dispatch, and the claim only takes
  // 'queued'. Both must exclude the ambiguous row.
  const before = (await admin.query("select count(*)::int n from public.message_outbox where school_id=$1 and status='ambiguous'", [schoolId])).rows[0].n;
  assert.ok(before >= 1, "no ambiguous fixture to test against");
  const claimed = (await admin.query("select id from public.claim_sms_outbox(50)")).rows.map((r) => r.id);
  const ambiguousIds = (await admin.query("select id from public.message_outbox where school_id=$1 and status='ambiguous'", [schoolId])).rows.map((r) => r.id);
  for (const id of ambiguousIds) {
    assert.ok(!claimed.includes(id), "an ambiguous message was claimed for a second send");
  }
});

test("S5C8-4 a second recovery is a no-op, so a stuck worker cannot manufacture resends", { skip }, async () => {
  const n = (await admin.query("select public.recover_stale_sms(30,3) n")).rows[0].n;
  assert.equal(n, 0, `${n} rows were recovered twice; recovery is not idempotent`);
});
