// Platform administration: boundary, KPIs, directory, detail, validated status changes, audit.
// Runs inside ONE transaction that is rolled back (no data is left behind).
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const id = () => randomUUID();
const tag = id().slice(0, 8);
const U = {};
let A, B;
const provisionTag=id().slice(0,8);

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
const root = (text, params = []) => c.query(text, params);
const denied = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message));
const newUser = async (n) => {
  const uid = id();
  await root("insert into auth.users (id, email) values ($1,$2)", [uid, `${n}.${tag}@test.local`]);
  return uid;
};
const overview = async () => (await as(U.platform, "select public.platform_overview() o")).rows[0].o;
const dir = async (args) =>
  (await as(U.platform, "select * from public.platform_directory($1,$2,$3,$4,$5,$6,$7,$8)", args)).rows;

before(async () => {
  await c.connect();
  await c.query("begin");
  await c.query("update public.system_settings set value = 'on' where key = 'self_service_school_registration'"); // tests create schools through register_school
  for (const n of ["platform", "ownerA", "ownerB", "plain"]) U[n] = await newUser(n);
  await root("insert into public.platform_admins (user_id) values ($1)", [U.platform]);
  A = (await as(U.ownerA, "select public.register_school($1,$2,'primary')", [`Alpha ${tag}`, `alpha-${tag}`])).rows[0].register_school;
  B = (await as(U.ownerB, "select public.register_school($1,$2,'secondary')", [`Bravo ${tag}`, `bravo-${tag}`])).rows[0].register_school;
  for (const n of ["Amina", "Baraka"]) {
    await as(U.ownerA, "insert into public.students (school_id,first_name,last_name,gender,date_of_birth) values ($1,$2,'Test','female','2018-05-05')", [A, n]);
  }
});
after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("atomic owner and school provisioning", () => {
  test("restricted callers cannot use the minimum-data legacy identity lookup", async () => {
    await denied(as(U.platform, "select public.platform_resolve_legacy_identity('nobody@test.local')"), /permission denied/);
  });

  test("reuses a legacy identity, creates the school atomically, and replays one request", async () => {
    const request=id();
    const email=`legacy-owner.${provisionTag}@test.local`;
    const legacy=await newUser(`legacy-owner-${provisionTag}`);
    await root("update auth.users set email=$1,encrypted_password='legacy-hash-must-not-copy' where id=$2",[email,legacy]);
    const args=[request,"Legacy Owner",email,"+255712345678",`Legacy ${provisionTag}`,`legacy-${provisionTag}`,"primary",null,null,null,null,"trial",30];
    const first=(await as(U.platform,"select public.platform_provision_school_owner($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) r",args)).rows[0].r;
    assert.equal(first.owner_user_id,legacy);
    assert.equal(first.account_kind,"legacy");
    assert.equal(first.activation_status,"pending");
    assert.equal(first.replayed,false);
    const replay=(await as(U.platform,"select public.platform_provision_school_owner($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) r",args)).rows[0].r;
    assert.equal(replay.school_id,first.school_id);
    assert.equal(replay.replayed,true);
    assert.equal((await root("select count(*)::int n from public.schools where slug=$1",[`legacy-${provisionTag}`])).rows[0].n,1);
    assert.equal((await root("select phone from public.profiles where id=$1",[legacy])).rows[0].phone,"+255712345678");
    assert.equal((await root("select \"emailVerified\" from better_auth.\"user\" where id=$1",[legacy])).rows[0].emailVerified,false);
    assert.equal((await root("select count(*)::int n from better_auth.account where \"userId\"=$1",[legacy])).rows[0].n,0);
  });

  test("creates a new unverified owner without a password or automatic verification", async () => {
    const email=`new-owner.${provisionTag}@test.local`;
    const r=(await as(U.platform,"select public.platform_provision_school_owner($1,$2,$3,null,$4,$5,'secondary',null,null,null,null,'trial',30) r",
      [id(),"New Owner",email,`New ${provisionTag}`,`new-owner-${provisionTag}`])).rows[0].r;
    assert.equal(r.account_kind,"created");
    assert.equal(r.credential_active,false);
    const user=(await root("select \"emailVerified\",\"verificationProvenance\" from better_auth.\"user\" where id=$1",[r.owner_user_id])).rows[0];
    assert.equal(user.emailVerified,false);
    assert.equal(user.verificationProvenance,"owner_activation_pending");
    assert.equal((await root("select count(*)::int n from better_auth.account where \"userId\"=$1",[r.owner_user_id])).rows[0].n,0);
    assert.equal((await root("select encrypted_password is null as empty from auth.users where id=$1",[r.owner_user_id])).rows[0].empty,true);
  });

  test("reuses an existing verified Better Auth credential unchanged", async () => {
    const owner=id();const email=`existing-owner.${provisionTag}@test.local`;const password="reviewed-hash-sentinel";
    await root("insert into better_auth.\"user\"(id,name,email,\"emailVerified\",\"verificationProvenance\") values($1,'Existing Owner',$2,true,'better_auth')",[owner,email]);
    await root("insert into better_auth.account(id,\"accountId\",\"providerId\",\"userId\",password) values($1,$2,'credential',$2,$3)",[id(),owner,password]);
    const r=(await as(U.platform,"select public.platform_provision_school_owner($1,$2,$3,null,$4,$5,'primary',null,null,null,null,'trial',30) r",
      [id(),"Existing Owner",email,`Existing ${provisionTag}`,`existing-owner-${provisionTag}`])).rows[0].r;
    assert.equal(r.owner_user_id,owner);assert.equal(r.account_kind,"existing");assert.equal(r.credential_active,true);assert.equal(r.activation_status,"not_needed");
    assert.equal((await root("select password from better_auth.account where \"userId\"=$1",[owner])).rows[0].password,password);
  });

  test("rolls identity creation back when school validation fails", async () => {
    const email=`rollback-owner.${provisionTag}@test.local`;
    await denied(as(U.platform,"select public.platform_provision_school_owner($1,$2,$3,null,$4,$5,'primary',null,null,null,null,'trial',30)",
      [id(),"Rollback Owner",email,`Rollback ${provisionTag}`,"invalid slug"]),/slug/);
    assert.equal((await root("select count(*)::int n from better_auth.\"user\" where email=$1",[email])).rows[0].n,0);
    assert.equal((await root("select count(*)::int n from auth.users where email=$1",[email])).rows[0].n,0);
  });

  test("claims delivery once and records terminal or ambiguous outcomes", async () => {
    // cycle 17 (S6-25): this used to be `... where activation_status='pending' limit 1`,
    // i.e. ANY pending request in the database. On a reused disposable database that is
    // a row from an earlier run, whose requesting user may since have been removed — and
    // platform_claim_owner_activation then fails 23503 on requested_by. Scope the pick to
    // the fixture this test created (its own provisionTag), so the test cannot depend on
    // what a previous run left behind.
    const row=(await root(`select r.idempotency_key from public.platform_school_provisioning_requests r
      join public.schools s on s.id = r.school_id
      where r.activation_status='pending' and s.slug = $1
      order by r.created_at desc limit 1`,[`legacy-${provisionTag}`])).rows[0];
    assert.equal((await as(U.platform,"select public.platform_claim_owner_activation($1) claimed",[row.idempotency_key])).rows[0].claimed,true);
    assert.equal((await as(U.platform,"select public.platform_claim_owner_activation($1) claimed",[row.idempotency_key])).rows[0].claimed,false);
    await as(U.platform,"select public.platform_report_owner_activation($1,false,'transport')",[row.idempotency_key]);
    assert.equal((await root("select activation_status from public.platform_school_provisioning_requests where idempotency_key=$1",[row.idempotency_key])).rows[0].activation_status,"ambiguous");
    assert.equal((await as(U.platform,"select public.platform_claim_owner_activation($1) claimed",[row.idempotency_key])).rows[0].claimed,false);
    await as(U.platform,"select public.platform_reconcile_owner_activation($1,'confirmed_not_submitted','Provider confirmed no message submission')",[row.idempotency_key]);
    assert.equal((await as(U.platform,"select public.platform_claim_owner_activation($1) claimed",[row.idempotency_key])).rows[0].claimed,true);
  });
});

describe("platform boundary", () => {
  test("every platform function refuses non-admins", async () => {
    for (const sql of [
      "select public.platform_overview()",
      "select * from public.platform_directory()",
      `select public.platform_school_detail('${A}')`,
      "select * from public.platform_audit_feed()",
      `select public.platform_transition_school('${A}','suspended','nonpayment')`,
    ]) {
      await denied(as(U.ownerA, sql), /Platform administrator/);
      await denied(as(U.plain, sql), /Platform administrator/);
    }
  });
});

describe("overview and directory", () => {
  test("overview counts live schools and exposes no student-level data", async () => {
    const o = await overview();
    assert.ok(o.schools_live >= 2 && o.students >= 2);
    assert.ok(Number(o.mrr) >= 0);
    assert.ok(!JSON.stringify(o).includes("Amina"));
  });
  test("directory: search, status filter, sort and pagination", async () => {
    let r = await dir([tag, null, null, null, "name", "asc", 20, 0]);
    assert.deepEqual(r.map((x) => x.slug), [`alpha-${tag}`, `bravo-${tag}`]);
    assert.equal(Number(r[0].total_count), 2);
    assert.equal(r[0].students, 2);
    r = await dir([tag, "active", null, null, "name", "desc", 1, 1]);
    assert.equal(r.length, 1);
    assert.equal(r[0].slug, `alpha-${tag}`);
    assert.equal(Number(r[0].total_count), 2);
    r = await dir([`%${tag}`, null, null, null, "created", "desc", 20, 0]); // wildcard is escaped, so no match
    assert.equal(r.length, 0);
  });
  test("subscription filters: none -> plan change -> expiring/overdue", async () => {
    assert.equal((await dir([tag, null, "none", null, "name", "asc", 20, 0])).length, 2);
    await as(U.platform, "select public.platform_set_school_plan($1,'standard','Upgrade requested')", [A]);
    assert.equal((await dir([tag, null, "none", null, "name", "asc", 20, 0])).length, 1);
    await root("update public.school_subscriptions set renews_on = current_date + 5 where school_id=$1", [A]);
    assert.equal((await dir([tag, null, "expiring", null, "name", "asc", 20, 0])).length, 1);
    await root("update public.school_subscriptions set renews_on = current_date - 2 where school_id=$1", [A]);
    assert.equal((await dir([tag, null, "overdue", null, "name", "asc", 20, 0])).length, 1);
    assert.equal((await dir([tag, null, null, "trial", "name", "asc", 20, 0])).length, 0);
  });
});

describe("school detail", () => {
  test("returns subscription, usage, owner contact; null for unknown school", async () => {
    const d = (await as(U.platform, "select public.platform_school_detail($1) d", [A])).rows[0].d;
    assert.equal(d.school.slug, `alpha-${tag}`);
    assert.equal(d.subscription.plan_key, "standard");
    assert.equal(d.usage.students, 2);
    assert.equal(d.owners[0].email, `ownerA.${tag}@test.local`);
    assert.equal((await as(U.platform, "select public.platform_school_detail($1) d", [id()])).rows[0].d, null);
  });
});

describe("status transitions", () => {
  test("suspend needs a reason, follows the state machine and is audited", async () => {
    await denied(as(U.platform, "select public.platform_transition_school($1,'suspended','')", [A]), /reason/);
    await as(U.platform, "select public.platform_transition_school($1,'suspended','Non-payment of fees')", [A]);
    assert.equal((await root("select status from public.schools where id=$1", [A])).rows[0].status, "suspended");
    await denied(as(U.platform, "select public.platform_transition_school($1,'suspended','again please')", [A]), /cannot be changed/);
    await as(U.platform, "select public.platform_transition_school($1,'active','')", [A]);
    const feed = (await as(U.platform, "select * from public.platform_audit_feed($1)", [A])).rows;
    const e = feed.find((x) => x.action === "platform.school_status_changed" && x.metadata.to === "suspended");
    assert.ok(e && e.metadata.from === "active" && e.metadata.reason === "Non-payment of fees");
  });
  test("closing is an archive: data stays, restore goes to suspended first", async () => {
    await as(U.platform, "select public.platform_transition_school($1,'closed','Contract ended')", [B]);
    assert.equal((await root("select count(*)::int n from public.schools where id=$1", [B])).rows[0].n, 1);
    assert.equal((await dir([tag, null, null, null, "name", "asc", 20, 0])).length, 1); // hidden from the live list
    assert.equal((await dir([tag, "all", null, null, "name", "asc", 20, 0])).length, 2);
    await denied(as(U.platform, "select public.platform_transition_school($1,'active','')", [B]), /cannot be changed/);
    await as(U.platform, "select public.platform_transition_school($1,'suspended','Restored for review')", [B]);
    await denied(as(U.platform, "select public.platform_transition_school($1,'bogus','xxxxxx')", [B]), /Invalid target/);
  });
});

describe("check_school_subscription", () => {
  test("marks long-overdue active subscriptions past_due and never raises", async () => {
    await root("update public.school_subscriptions set status='active', renews_on = current_date - 30 where school_id=$1", [A]);
    const r = await as(U.ownerA, "select public.check_school_subscription($1) s", [A]);
    assert.equal(r.rows[0].s, "past_due");
    // School B was closed by the preceding lifecycle test: even its owner is no longer an active member.
    await denied(as(U.ownerB, "select public.check_school_subscription($1) s", [B]), /Permission denied/);
    assert.equal((await as(U.platform, "select public.check_school_subscription($1) s", [B])).rows[0].s, "none");
  });
});
