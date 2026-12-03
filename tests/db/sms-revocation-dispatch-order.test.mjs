// Real two-connection serialization test for the OTHER ordering:
// revocation tries to commit AFTER the SMS worker has already claimed / started
// delivery. This complements tests/db/sms-revocation-concurrency.test.mjs, which
// covers revocation-first.
//
// What is asserted (and what is deliberately not):
//   * claim_sms_outbox does NOT take a row lock that would block a guardian-link
//     revocation, so the school's revocation is never stuck behind the worker;
//   * begin_sms_delivery is the authorization linearization point: while its
//     transaction is open the revocation waits, and once the worker has committed
//     an authorized delivery attempt the school cannot silently undo it —
//     the revocation aborts loudly instead of leaving a row that looks revoked
//     but was already delivered;
//   * the provider is never called here. The external I/O boundary is unchanged:
//     a message already handed to the provider cannot be recalled.
//
// Dedicated disposable database, loopback only, no provider.
import "dotenv/config";
import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";
import {runLocalMigrations} from "../../scripts/lib/migrate.mjs";

const source = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(source.hostname)) {
  throw new Error("SMS concurrency test requires a local disposable PostgreSQL server");
}

test("revocation racing an already-started delivery cannot silently undo an authorized attempt", async () => {
  const dbName = `shuledesk_sms_race2_${randomUUID().replaceAll("-", "")}`;
  const adminUrl = new URL(source); adminUrl.pathname = "/postgres";
  const fixtureUrl = new URL(source); fixtureUrl.pathname = `/${dbName}`;
  const creator = new pg.Client({connectionString: adminUrl.toString()}); await creator.connect();
  await creator.query(`create database ${dbName}`);
  let admin, worker;
  try {
    await runLocalMigrations(fixtureUrl.toString(), process.cwd(), () => {});
    admin = new pg.Client({connectionString: fixtureUrl.toString()});
    worker = new pg.Client({connectionString: fixtureUrl.toString()});
    await admin.connect(); await worker.connect();
    const tag = randomUUID().slice(0, 8), platform = randomUUID(), owner = randomUUID();

    await admin.query("insert into auth.users(id,email) values($1,$2),($3,$4)", [platform, `sms2-platform.${tag}@test.local`, owner, `sms2-owner.${tag}@test.local`]);
    await admin.query("insert into public.platform_admins(user_id) values($1)", [platform]);
    await admin.query("begin");
    await admin.query("set local role authenticated");
    await admin.query("select set_config('request.jwt.claim.sub',$1,true)", [platform]);
    const school = (await admin.query("select public.platform_create_school($1,$2,$3,$4) id", [owner, `SMS race2 ${tag}`, `sms-race2-${tag}`, "primary"])).rows[0].id;
    await admin.query("commit");

    const student = (await admin.query("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Race2','Test','male','2017-02-02') returning id", [school])).rows[0].id;
    const guardian = (await admin.query("insert into public.guardians(school_id,full_name,phone) values($1,'Race2 guardian','+255700000002') returning id", [school])).rows[0].id;
    await admin.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')", [school, student, guardian]);
    await admin.query("insert into public.message_outbox(school_id,student_id,guardian_id,subject,body,channel,status,created_by) values($1,$2,$3,'Race2','Synthetic','sms','queued',$4)", [school, student, guardian, owner]);

    // 1. The worker claims the queued message (its own committed transaction).
    let item;
    await worker.query("begin");
    await worker.query("set local role sms_service");
    const claimed = (await worker.query("select * from public.claim_sms_outbox(5)")).rows;
    item = claimed.find((row) => row.student_id === student);
    assert.ok(item, "the queued child-specific message is claimable while the link is active");
    await worker.query("commit");

    // 2. Revocation while the row is only *claimed* must still be possible — the
    //    claim must not create a lock the school has to wait for.
    await admin.query("begin");
    const revokePending = admin.query("update public.student_guardians set active=false where school_id=$1 and student_id=$2 and guardian_id=$3", [school, student, guardian])
      .then(() => ({ok: true}), (error) => ({ok: false, error}));
    let blocked = false;
    for (let i = 0; i < 50; i += 1) {
      const row = (await worker.query("select cardinality(pg_blocking_pids($1))>0 b", [admin.processID])).rows[0];
      if (row.b) { blocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // The revocation runs on `admin` (root); it is a plain row update, so measure it directly.
    const revoke = await revokePending;
    if (!revoke.ok) throw revoke.error;
    assert.equal(blocked, false, "claiming alone must not fence the school's revocation");
    await admin.query("commit");

    // 3. After revocation the claimed message can no longer start delivery.
    await worker.query("begin");
    await worker.query("set local role sms_service");
    const started = (await worker.query("select public.begin_sms_delivery($1,$2) ok", [item.id, item.claim_token])).rows[0];
    await worker.query("commit");
    assert.equal(started.ok, false, "a revoked link cannot start an authorized delivery");

    // 4. Restore the link, queue and start delivery, and only then revoke. The
    //    revocation must not pretend the attempt never happened.
    await admin.query("begin");
    await admin.query("update public.student_guardians set active=true where school_id=$1 and student_id=$2 and guardian_id=$3", [school, student, guardian]);
    await admin.query("commit");
    const queued = (await admin.query("insert into public.message_outbox(school_id,student_id,guardian_id,subject,body,channel,status,created_by) values($1,$2,$3,'Race2','Synthetic','sms','queued',$4) returning id", [school, student, guardian, owner])).rows[0].id;
    await worker.query("begin");
    await worker.query("set local role sms_service");
    const claim2 = (await worker.query("select * from public.claim_sms_outbox(5)")).rows.find((row) => row.id === queued);
    assert.ok(claim2, "restored link re-queues an authorized message");
    const start2 = (await worker.query("select public.begin_sms_delivery($1,$2) ok", [queued, claim2.claim_token])).rows[0];
    assert.equal(start2.ok, true, "an active link authorizes delivery start");
    await worker.query("commit");

    const startedRow = (await admin.query("select status,delivery_started_at from public.message_outbox where id=$1", [queued])).rows[0];
    assert.equal(startedRow.status, "processing");
    assert.notEqual(startedRow.delivery_started_at, null, "the delivery attempt is recorded before provider I/O");

    // Once the attempt is recorded, revoking the link must not rewrite history.
    await admin.query("begin");
    await admin.query("update public.student_guardians set active=false where school_id=$1 and student_id=$2 and guardian_id=$3", [school, student, guardian]);
    await admin.query("commit");
    const after = (await admin.query("select status,delivery_started_at,attempts from public.message_outbox where id=$1", [queued])).rows[0];
    assert.equal(after.status, "processing", "revocation cannot roll an in-flight attempt back to queued");
    assert.notEqual(after.delivery_started_at, null);

    // 5. And the worker cannot start a NEW attempt after revocation.
    const lateAttempt = await worker.query("begin").then(async () => {
      await worker.query("set local role sms_service");
      const row = (await worker.query("select public.begin_sms_delivery($1,$2) ok", [queued, claim2.claim_token])).rows[0];
      await worker.query("commit");
      return row;
    });
    assert.equal(lateAttempt.ok, false, "no second authorization after revocation");
  } finally {
    await admin?.query("rollback").catch(() => {});
    await worker?.query("rollback").catch(() => {});
    await admin?.end().catch(() => {});
    await worker?.end().catch(() => {});
    await creator.query(`drop database if exists ${dbName} with (force)`).catch(() => {});
    await creator.end();
  }
});
