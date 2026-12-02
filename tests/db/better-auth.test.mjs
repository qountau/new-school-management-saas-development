import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
before(() => c.connect());
after(() => c.end());

test("every migrated Better Auth identity retains its business UUID", async () => {
  const { rows: [r] } = await c.query(`select count(*)::int as mapped,
      count(*) filter(where u.id is null)::int as missing
    from better_auth."user" b left join auth.users u on u.id::text=b.id`);
  assert.equal(r.missing, 0, `${r.missing} Better Auth identities lack their required business identity mapping`);
});

test("Better Auth login is non-admin, non-inheriting and has no role memberships",async()=>{const role=(await c.query(`select rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolinherit,rolreplication,rolbypassrls from pg_roles where rolname='better_auth_runtime'`)).rows[0];assert.deepEqual(role,{rolcanlogin:true,rolsuper:false,rolcreaterole:false,rolcreatedb:false,rolinherit:false,rolreplication:false,rolbypassrls:false});assert.equal((await c.query(`select count(*)::int n from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname='better_auth_runtime'`)).rows[0].n,0);});

test("credential, session, verification and MFA tables are isolated from application role", async () => {
  await c.query("begin");
  try {
    await c.query("set local role authenticated");
    for (const table of ['"user"', 'session', 'account', 'verification', '"twoFactor"']) {
      await assert.rejects(c.query(`select * from better_auth.${table} limit 1`), /permission denied|row-level security/i);
      await c.query("rollback");
      await c.query("begin");
      await c.query("set local role authenticated");
    }
  } finally { await c.query("rollback"); }
});

test("dedicated Better Auth role can create, read and revoke a session", async () => {
  const user=randomUUID();const email=`auth-role-${user}@test.local`;
  await c.query("begin");
  try{
    await c.query("set local role better_auth_runtime");
    await c.query(`insert into better_auth."user"(id,name,email,"verificationProvenance") values($1,'Auth Role Test',$2,'test')`,[user,email]);
    await c.query(`insert into better_auth.session(id,"expiresAt",token,"userId") values($1,now()+interval '1 hour',$2,$3)`,[randomUUID(),randomUUID(),user]);
    assert.equal((await c.query(`select count(*)::int n from better_auth.session where "userId"=$1`,[user])).rows[0].n,1);
    await c.query(`delete from better_auth.session where "userId"=$1`,[user]);
    assert.equal((await c.query(`select count(*)::int n from better_auth.session where "userId"=$1`,[user])).rows[0].n,0);
  }finally{await c.query("rollback");}
});

test("TOTP replay consumption is persistent and atomic across connections", async () => {
  const user = randomUUID();
  await c.query(`insert into auth.users(id,email) values($1,$2)`, [user, `replay-${user}@test.local`]);
  await c.query(`insert into better_auth."user"(id,name,email,"verificationProvenance") values($1,'Replay Test',$2,'test')`, [user, `replay-${user}@test.local`]);
  const digest = createHash("sha256").update(randomUUID()).digest("hex");
  const clients = [new pg.Client({ connectionString: process.env.DATABASE_URL }), new pg.Client({ connectionString: process.env.DATABASE_URL })];
  await Promise.all(clients.map((client) => client.connect()));
  try {
    const results = await Promise.all(clients.map(async (client) => {
      await client.query("begin");
      await client.query("set local role better_auth_runtime");
      const result = await client.query("select better_auth.consume_totp_code($1,$2,120) accepted", [user, digest]);
      await client.query("commit");
      return result.rows[0].accepted;
    }));
    assert.deepEqual(results.sort(), [false, true]);
  } finally {
    await Promise.all(clients.map((client) => client.end()));
  }
});

test("application role cannot invoke the TOTP replay guard", async () => {
  await c.query("begin");
  try {
    await c.query("set local role authenticated");
    await assert.rejects(c.query("select better_auth.consume_totp_code($1,$2,120)", [randomUUID(), "a".repeat(64)]), /permission denied/i);
  } finally { await c.query("rollback"); }
});

test("automated workers resolve to explicit credential-less system actors", async () => {
  const { rows } = await c.query(`select public.platform_settlement_actor()::text settlement,
    public.platform_automation_actor()::text automation`);
  assert.equal(rows[0].settlement, "00000000-0000-4000-8000-000000000101");
  assert.equal(rows[0].automation, "00000000-0000-4000-8000-000000000102");
  const accounts = await c.query(`select count(*)::int n from better_auth.account
    where "userId" in ($1,$2)`, [rows[0].settlement, rows[0].automation]);
  assert.equal(accounts.rows[0].n, 0);
});
