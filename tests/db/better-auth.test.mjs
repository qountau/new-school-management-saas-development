import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const privilegeDiagnostic=(category,value)=>{mkdirSync("test-results",{recursive:true});writeFileSync("test-results/auth-role-privileges.json",JSON.stringify({category,value},null,2));};
const privilegeQuery=async(text)=>{try{return await c.query(text);}catch(error){privilegeDiagnostic("query_error",{message:error instanceof Error?error.message:"unknown query error"});throw error;}};
before(() => c.connect());
after(() => c.end());

test("every migrated Better Auth identity retains its business UUID", async () => {
  const { rows: [r] } = await c.query(`select count(*)::int as mapped,
      count(*) filter(where u.id is null)::int as missing
    from better_auth."user" b left join auth.users u on u.id::text=b.id`);
  assert.equal(r.missing, 0, `${r.missing} Better Auth identities lack their required business identity mapping`);
});

test("Better Auth login is non-admin, non-inheriting and has no role memberships",async()=>{const role=(await c.query(`select rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolinherit,rolreplication,rolbypassrls from pg_roles where rolname='better_auth_runtime'`)).rows[0];assert.deepEqual(role,{rolcanlogin:true,rolsuper:false,rolcreaterole:false,rolcreatedb:false,rolinherit:false,rolreplication:false,rolbypassrls:false});assert.equal((await c.query(`select count(*)::int n from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname='better_auth_runtime'`)).rows[0].n,0);});

test("Better Auth role has only the catalog privileges required by its adapter and identity bridge",async()=>{
  const relations=(await privilegeQuery(`select n.nspname,c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('public','auth') and c.relkind in ('r','p','v','m','f')
      and has_table_privilege('better_auth_runtime',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    order by n.nspname,c.relname`)).rows;
  if(relations.length){privilegeDiagnostic("relations",relations);console.log(`::error title=AUTH-003 unexpected relation privileges::${JSON.stringify(relations)}`);}
  assert.deepEqual(relations,[],"auth login must not have direct business relation privileges");
  const sequences=(await privilegeQuery(`with candidate as materialized (
      select n.nspname,c.relname,c.oid from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in ('public','auth') and c.relkind='S'
    ) select nspname,relname from candidate
      where has_sequence_privilege('better_auth_runtime',oid,'USAGE,SELECT,UPDATE') order by nspname,relname`)).rows;
  if(sequences.length){privilegeDiagnostic("sequences",sequences);console.log(`::error title=AUTH-003 unexpected sequence privileges::${JSON.stringify(sequences)}`);}
  assert.deepEqual(sequences,[],"auth login must not have business sequence privileges");
  const functions=(await privilegeQuery(`select n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) arguments
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','auth','better_auth') and p.prosecdef and has_function_privilege('better_auth_runtime',p.oid,'EXECUTE')
    order by n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)`)).rows;
  const allowedFunctions=[
    {nspname:"better_auth",proname:"consume_totp_code",arguments:"p_user text, p_digest text, p_ttl_seconds integer"},
    {nspname:"public",proname:"sync_better_auth_identity",arguments:"p_id uuid, p_email text, p_name text"},
  ];
  if(JSON.stringify(functions)!==JSON.stringify(allowedFunctions)){privilegeDiagnostic("security_definer_functions",functions);console.log(`::error title=AUTH-003 unexpected SECURITY DEFINER privileges::${JSON.stringify(functions)}`);}
  assert.deepEqual(functions,allowedFunctions);
  const schemas=(await privilegeQuery(`select has_schema_privilege('better_auth_runtime','better_auth','USAGE') better_auth_usage,
    has_schema_privilege('better_auth_runtime','better_auth','CREATE') better_auth_create,
    has_schema_privilege('better_auth_runtime','public','CREATE') public_create,
    has_schema_privilege('better_auth_runtime','auth','CREATE') auth_create`)).rows[0];
  const allowedSchemas={better_auth_usage:true,better_auth_create:false,public_create:false,auth_create:false};
  if(JSON.stringify(schemas)!==JSON.stringify(allowedSchemas)){privilegeDiagnostic("schemas",schemas);console.log(`::error title=AUTH-003 unexpected schema privileges::${JSON.stringify(schemas)}`);}
  assert.deepEqual(schemas,allowedSchemas);
});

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
