// Real PostgreSQL concurrency proof for idempotent owner/school provisioning.
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";

const root=new pg.Client({connectionString:process.env.DATABASE_URL});
const id=()=>randomUUID();
const tag=id().slice(0,8);
const admin=id();
const request=id();
const email=`parallel-owner.${tag}@test.local`;
const slug=`parallel-${tag}`;

before(async()=>{
  await root.connect();
  await root.query("insert into auth.users(id,email) values($1,$2)",[admin,`parallel-admin.${tag}@test.local`]);
  await root.query("insert into public.platform_admins(user_id) values($1)",[admin]);
});
after(async()=>{await root.end();});

async function provision(){
  const c=new pg.Client({connectionString:process.env.DATABASE_URL});
  await c.connect();
  try{
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)",[admin]);
    const r=await c.query("select public.platform_provision_school_owner($1,$2,$3,null,$4,$5,'primary',null,null,null,null,'trial',30) r",
      [request,"Parallel Owner",email,`Parallel ${tag}`,slug]);
    await c.query("commit");
    return r.rows[0].r;
  }catch(error){await c.query("rollback");throw error;}finally{await c.end();}
}

test("parallel duplicate requests converge on one durable school and identity",async()=>{
  const results=await Promise.all(Array.from({length:8},()=>provision()));
  assert.equal(new Set(results.map(r=>r.school_id)).size,1);
  assert.equal(new Set(results.map(r=>r.owner_user_id)).size,1);
  assert.equal(results.filter(r=>r.replayed===false).length,1);
  assert.equal(results.filter(r=>r.replayed===true).length,7);
  assert.equal((await root.query("select count(*)::int n from public.schools where slug=$1",[slug])).rows[0].n,1);
  assert.equal((await root.query("select count(*)::int n from better_auth.\"user\" where email=$1",[email])).rows[0].n,1);
});
