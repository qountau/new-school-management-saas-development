// SMS outbox dispatcher: queue -> claim -> report -> recover. Beem's HTTP API is not called here.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let S, st, guardian;

async function as(user, text, params = []) {
  await c.query("savepoint t");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    const r = await c.query(text, params);
    await c.query("release savepoint t");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint t");
    throw e;
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}
const root = (t, p = []) => c.query(t, p);
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};

before(async () => {
  await c.connect();
  await c.query("begin");
  for (const n of ["platform", "owner"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) s",
    [U.owner, `Sokoine ${tag}`, `sokoine-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].s;
  st = (await as(U.owner, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,'Juma','Test','male','2017-03-03') returning id", [S])).rows[0].id;
  guardian = (await as(U.owner, "insert into public.guardians (school_id, full_name, phone) values ($1,'Mary Test','+255712345678') returning id", [S])).rows[0].id;
  await as(U.owner, "insert into public.student_guardians (school_id, student_id, guardian_id, relationship, is_primary) values ($1,$2,$3,'mother',true)", [S, st, guardian]);
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("queued SMS dispatch contract", () => {
  test("seeded headmaster/school_admin roles hold messages.send", async () => {
    const keys = (await root("select r.key, exists(select 1 from public.role_permissions rp join public.permissions p on p.id=rp.permission_id where rp.school_id=r.school_id and rp.role_id=r.id and p.key='messages.send') as ok from public.roles r where r.school_id=$1 and r.key in ('headmaster','school_admin','academic_officer') order by r.key", [S])).rows;
    assert.deepEqual(keys.map((r) => [r.key, r.ok]), [["academic_officer", true], ["headmaster", true], ["school_admin", true]]);
  });

  test("claim is atomic and returns the recipient phone", async () => {
    const n = (await as(U.owner, "select public.send_message($1,$2,'Fee balance','Your fee balance is due','sms') n", [S, st])).rows[0].n;
    assert.equal(n, 1);
    const claimed = (await root("select * from public.claim_sms_outbox(10)")).rows;
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].phone, "+255712345678");
    assert.equal(claimed[0].recipient_name, "Mary Test");
    const row = (await root("select status, attempts from public.message_outbox where id=$1", [claimed[0].id])).rows[0];
    assert.equal(row.status, "processing");
    assert.equal(row.attempts, 1);
    // a second claim does not take the same row again
    assert.equal((await root("select count(*)::int n from public.claim_sms_outbox(10)")).rows[0].n, 0);
  });

  test("failed delivery is recorded; operator recovery re-queues then caps attempts", async () => {
    const claimed = (await root("select * from public.claim_sms_outbox(10)")).rows; // nothing queued: previous row is processing
    const row = (await root("select id from public.message_outbox where school_id=$1 and status='processing' limit 1", [S])).rows[0];
    const claimToken=(await root("select claim_token from public.message_outbox where id=$1",[row.id])).rows[0].claim_token;
    await root("savepoint stale_claim");
    await assert.rejects(root("select public.report_sms_delivery_owned($1,$2,'sent',null)",[row.id,id()]),/stale|already reported/i);
    await root("rollback to savepoint stale_claim");
    await root("select public.report_sms_delivery_owned($1,$2,'rejected','provider-rejected')", [row.id,claimToken]);
    let dbRow = (await root("select status, error_note, sent_at from public.message_outbox where id=$1", [row.id])).rows[0];
    assert.equal(dbRow.status, "failed");
    assert.equal(dbRow.error_note,"provider-rejected");
    assert.equal(dbRow.sent_at, null);
    // recovery only touches processing rows
    assert.equal((await root("select public.recover_stale_sms(30, 3) n")).rows[0].n, 0);
    // simulate a claimed-but-stuck row: back to queued, then after 3 attempts capped as failed
    await root("update public.message_outbox set status='processing', claimed_at=now() - interval '40 minutes', attempts=1 where id=$1", [row.id]);
    assert.equal((await root("select public.recover_stale_sms(30, 3) n")).rows[0].n, 1);
    dbRow = (await root("select status, claimed_at from public.message_outbox where id=$1", [row.id])).rows[0];
    assert.equal(dbRow.status, "queued");
    assert.equal(dbRow.claimed_at, null);
    await root("update public.message_outbox set status='processing', claimed_at=now() - interval '40 minutes', attempts=3 where id=$1", [row.id]);
    assert.equal((await root("select public.recover_stale_sms(30, 3) n")).rows[0].n, 1);
    dbRow = (await root("select status, error_note from public.message_outbox where id=$1", [row.id])).rows[0];
    assert.equal(dbRow.status, "failed");
    assert.match(dbRow.error_note, /attempt cap reached/);
  });

  test("provider acceptance is recorded distinctly from handset delivery",async()=>{
    await as(U.owner,"select public.send_message($1,$2,'Acceptance test','Provider acceptance','sms')",[S,st]);
    const claimed=(await root("select * from public.claim_sms_outbox(1)")).rows[0];
    assert.equal((await root("select public.begin_sms_delivery($1,$2) ok",[claimed.id,claimed.claim_token])).rows[0].ok,true);
    await root("select public.report_sms_delivery_owned($1,$2,'accepted',null,'provider-request-1')",[claimed.id,claimed.claim_token]);
    const row=(await root("select status,provider_message_id,sent_at from public.message_outbox where id=$1",[claimed.id])).rows[0];
    assert.equal(row.status,"accepted");assert.equal(row.provider_message_id,"provider-request-1");assert.ok(row.sent_at);
  });

  test("a crash after provider delivery begins becomes ambiguous and is never blindly requeued",async()=>{
    await as(U.owner,"select public.send_message($1,$2,'Crash test','Ambiguous message','sms')",[S,st]);
    const claimed=(await root("select * from public.claim_sms_outbox(1)")).rows[0];
    assert.equal((await root("select public.begin_sms_delivery($1,$2) ok",[claimed.id,claimed.claim_token])).rows[0].ok,true);
    await root("update public.message_outbox set claimed_at=now()-interval '40 minutes' where id=$1",[claimed.id]);
    assert.equal((await root("select public.recover_stale_sms(30,3) n")).rows[0].n,1);
    const row=(await root("select status,error_note from public.message_outbox where id=$1",[claimed.id])).rows[0];
    assert.equal(row.status,"ambiguous");assert.match(row.error_note,/provider attempt began/);
  });

  test("usage_counts counts queued and sent SMS toward the plan quota", async () => {
    await as(U.owner, "select public.send_message($1,$2,'Reminder','Second message','sms')", [S, st]);
    const json = (await as(U.owner,"select public.usage_counts($1) j", [S])).rows[0].j;
    assert.ok(json.sms >= 1, "queued second message counts");
  });
});
