// Actual dispatcher with a network-blocking provider double and a separate synthetic DB.
import "dotenv/config";
import "../storage/register.mjs";
import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";
import {runLocalMigrations} from "../../scripts/lib/migrate.mjs";

const source=new URL(process.env.DATABASE_URL);
if(!["localhost","127.0.0.1","::1","[::1]"].includes(source.hostname)) throw new Error("SMS dispatcher test requires local disposable PostgreSQL");

test("dispatcher suppresses revoked delivery before claim and after claim, and sends an authorized message through a provider double",async()=>{
 const name=`shuledesk_sms_app_${randomUUID().replaceAll('-','')}`;
 const adminUrl=new URL(source);adminUrl.pathname="/postgres";
 const dbUrl=new URL(source);dbUrl.pathname=`/${name}`;
 const creator=new pg.Client({connectionString:adminUrl.toString()});await creator.connect();
 await creator.query(`create database ${name}`);
 let admin,pool,originalFetch;
 try {
  await runLocalMigrations(dbUrl.toString(),process.cwd(),()=>{});
  admin=new pg.Client({connectionString:dbUrl.toString()});await admin.connect();
  const tag=randomUUID().slice(0,8),platform=randomUUID(),owner=randomUUID();
  await admin.query("insert into auth.users(id,email) values($1,$2),($3,$4)",[platform,`dispatch-platform.${tag}@test.local`,owner,`dispatch-owner.${tag}@test.local`]);
  await admin.query("insert into public.platform_admins(user_id) values($1)",[platform]);
  await admin.query("begin");await admin.query("set local role authenticated");await admin.query("select set_config('request.jwt.claim.sub',$1,true)",[platform]);
  const school=(await admin.query("select public.platform_create_school($1,$2,$3,$4) id",[owner,`Dispatcher ${tag}`,`dispatch-${tag}`,"primary"])).rows[0].id;
  await admin.query("commit");
  const student=(await admin.query("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Dispatch','Child','female','2018-01-01') returning id",[school])).rows[0].id;
  const guardian=(await admin.query("insert into public.guardians(school_id,full_name,phone) values($1,'Dispatch guardian','+255700000001') returning id",[school])).rows[0].id;
  await admin.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[school,student,guardian]);
  const enqueue=async()=> (await admin.query("insert into public.message_outbox(school_id,student_id,guardian_id,subject,body,channel,created_by) values($1,$2,$3,'Synthetic','Test body','sms',$4) returning id",[school,student,guardian,owner])).rows[0].id;
  const setActive=active=>admin.query("update public.student_guardians set active=$1 where school_id=$2 and student_id=$3 and guardian_id=$4",[active,school,student,guardian]);
  if(!process.env.RUNTIME_DATABASE_URL) throw new Error("RUNTIME_DATABASE_URL is required");
  const runtimeUrl=new URL(process.env.RUNTIME_DATABASE_URL);
  if(runtimeUrl.hostname!==source.hostname||runtimeUrl.port!==source.port||runtimeUrl.username!=="shuledesk_app_test") throw new Error("Runtime login must target the same local disposable server");
  runtimeUrl.pathname=`/${name}`;
  process.env.DATABASE_URL=runtimeUrl.toString();process.env.SMS_DISPATCH_ENABLED="on";
  process.env.BEEM_API_KEY="synthetic";process.env.BEEM_SECRET_KEY="synthetic";process.env.BEEM_SENDER_ID="TestSender";
  originalFetch=globalThis.fetch;let sends=0;
  globalThis.fetch=async()=>{sends++;return new Response(JSON.stringify({successful:true,request_id:"synthetic-provider-id",code:100}),{status:200});};
  ({pool}=await import("../../src/db/index.ts"));
  const {dispatchSmsOutbox}=await import("../../src/lib/sms/dispatch.ts");
  const id=await enqueue();await setActive(false);
  assert.equal((await dispatchSmsOutbox()).scanned,0);assert.equal(sends,0);
  await setActive(true);
  // Intercept the actual worker DB connection, and commit revocation after claim
  // but immediately before the dispatcher issues begin_sms_delivery.
  const connect=pool.connect.bind(pool);let revoked=false;
  pool.connect=async()=>{
    const client=await connect();const query=client.query.bind(client);
    client.query=async(...args)=>{
      if(!revoked&&typeof args[0]==="string"&&args[0].includes("public.begin_sms_delivery")){
        revoked=true;await setActive(false);
      }
      return query(...args);
    };
    const release=client.release.bind(client);
    client.release=(...args)=>{client.query=query;client.release=release;return release(...args);};
    return client;
  };
  const denied=await dispatchSmsOutbox();pool.connect=connect;
  assert.equal(revoked,true);assert.equal(denied.scanned,1);assert.equal(denied.failed,1);assert.equal(sends,0);
  const failed=(await admin.query("select status,delivery_started_at from public.message_outbox where id=$1",[id])).rows[0];
  assert.equal(failed.status,"failed");assert.equal(failed.delivery_started_at,null);
  await setActive(true);const allowedId=await enqueue();
  const allowed=await dispatchSmsOutbox();assert.equal(allowed.scanned,1);assert.equal(allowed.accepted,1);assert.equal(sends,1);
  assert.equal((await admin.query("select status from public.message_outbox where id=$1",[allowedId])).rows[0].status,"accepted");
 } finally {
  if(originalFetch)globalThis.fetch=originalFetch;
  if(pool)await pool.end();
  if(admin)await admin.end();
  await creator.query(`drop database ${name} with (force)`);await creator.end();
 }
});
