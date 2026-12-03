// Real two-connection serialization test in a dedicated disposable database.
// Never use a production server; no provider is called.
import "dotenv/config";
import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";
import {runLocalMigrations} from "../../scripts/lib/migrate.mjs";

const source=new URL(process.env.DATABASE_URL);
if(!["localhost","127.0.0.1","::1","[::1]"].includes(source.hostname)) throw new Error("SMS concurrency test requires a local disposable PostgreSQL server");
test("revocation committing before delivery authorization prevents a claimed SMS",async()=>{
 const dbName=`shuledesk_sms_race_${randomUUID().replaceAll('-','')}`;
 const adminUrl=new URL(source); adminUrl.pathname='/postgres';
 const fixtureUrl=new URL(source); fixtureUrl.pathname=`/${dbName}`;
 const creator=new pg.Client({connectionString:adminUrl.toString()}); await creator.connect();
 await creator.query(`create database ${dbName}`);
 let admin, worker;
 try {
 await runLocalMigrations(fixtureUrl.toString(),process.cwd(),()=>{});
 admin=new pg.Client({connectionString:fixtureUrl.toString()});
 worker=new pg.Client({connectionString:fixtureUrl.toString()});
 await admin.connect(); await worker.connect();
 const tag=randomUUID().slice(0,8), platform=randomUUID(), owner=randomUUID();
 let school,student,guardian,claim=randomUUID(),item;
 try {
  // A separate committed fixture is needed so both transactions see it.
  await admin.query("insert into auth.users(id,email) values($1,$2),($3,$4)",[platform,`sms-platform.${tag}@test.local`,owner,`sms-owner.${tag}@test.local`]);
  await admin.query("insert into public.platform_admins(user_id) values($1)",[platform]);
  await admin.query("begin");
  await admin.query("set local role authenticated");
  await admin.query("select set_config('request.jwt.claim.sub',$1,true)",[platform]);
  school=(await admin.query("select public.platform_create_school($1,$2,$3,$4) id",[owner,`SMS race ${tag}`,`sms-race-${tag}`,"primary"])).rows[0].id;
  await admin.query("commit");
  student=(await admin.query("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Race','Test','female','2018-01-01') returning id",[school])).rows[0].id;
  guardian=(await admin.query("insert into public.guardians(school_id,full_name,phone) values($1,'Race guardian','+255700000001') returning id",[school])).rows[0].id;
  await admin.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[school,student,guardian]);
  item=(await admin.query("insert into public.message_outbox(school_id,student_id,guardian_id,subject,body,channel,status,created_by,claim_token,claimed_at) values($1,$2,$3,'Race test','Synthetic body','sms','processing',$4,$5,now()) returning id",[school,student,guardian,owner,claim])).rows[0].id;
  await admin.query("begin");
  await admin.query("update public.student_guardians set active=false where school_id=$1 and student_id=$2 and guardian_id=$3",[school,student,guardian]);
  await worker.query("begin"); await worker.query("set local role sms_service");
  // Attach both handlers immediately: the query can reject before it is awaited.
  const pending=worker.query("select public.begin_sms_delivery($1,$2) ok",[item,claim]).then(value=>({value}),error=>({error}));
  let blocked=false;
  for(let i=0;i<100;i++){
   const row=(await admin.query("select cardinality(pg_blocking_pids($1))>0 blocked",[worker.processID])).rows[0];
   if(row.blocked){blocked=true;break;}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(blocked,true,"delivery start must wait for the guardian-link update");
  await admin.query("commit");
  const result=await pending;
  if(result.error) throw result.error;
  assert.equal(result.value.rows[0].ok,false);
  await worker.query("commit");
  const status=(await admin.query("select status,delivery_started_at from public.message_outbox where id=$1",[item])).rows[0];
  assert.equal(status.status,"failed"); assert.equal(status.delivery_started_at,null);
 } finally {
  await admin.query("rollback").catch(()=>{}); await worker.query("rollback").catch(()=>{});
  await admin.end(); await worker.end();
 }
 } finally {
  await creator.query(`drop database ${dbName} with (force)`);
  await creator.end();
 }
});
