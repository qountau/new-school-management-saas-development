import "dotenv/config";
import assert from "node:assert/strict";
import {after,before,describe,test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c=new pg.Client({connectionString:process.env.DATABASE_URL});
const tag=randomUUID().slice(0,8);const U={};let schoolA,schoolB,ticketA,ticketB;

async function root(text,params=[]){return c.query(text,params);}
async function as(user,text,params=[]){
 await c.query("savepoint support_reply");
 try{
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)",[user]);
  const result=await c.query(text,params);await c.query("release savepoint support_reply");return result;
 }catch(error){await c.query("rollback to savepoint support_reply");throw error;}
 finally{await c.query("reset role");await c.query("select set_config('request.jwt.claim.sub','',true)");}
}
async function user(name){const id=randomUUID();await root("insert into auth.users(id,email) values($1,$2)",[id,`${name}.${tag}@test.local`]);return id;}

before(async()=>{
 await c.connect();await c.query("begin");U.platform=await user("platform");U.ownerA=await user("owner-a");U.ownerB=await user("owner-b");
 await root("insert into public.platform_admins(user_id) values($1)",[U.platform]);
 schoolA=(await as(U.platform,"select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) id",[U.ownerA,`Support A ${tag}`,`support-a-${tag}`,"primary",null,null,null,null,"trial",30])).rows[0].id;
 schoolB=(await as(U.platform,"select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) id",[U.ownerB,`Support B ${tag}`,`support-b-${tag}`,"primary",null,null,null,null,"trial",30])).rows[0].id;
 ticketA=(await as(U.ownerA,"insert into public.support_tickets(school_id,subject,body,category,priority,created_by) values($1,'Printer issue','The printer does not respond.','technical','normal',$2) returning id",[schoolA,U.ownerA])).rows[0].id;
 ticketB=(await as(U.ownerB,"insert into public.support_tickets(school_id,subject,body,category,priority,created_by) values($1,'Foreign issue','A different school ticket.','technical','normal',$2) returning id",[schoolB,U.ownerB])).rows[0].id;
});
after(async()=>{await c.query("rollback");await c.end();});

describe("support ticket replies",()=>{
 test("restricted member insert persists exact tenant, ticket, body, and author",async()=>{
  const body="Restarted and verified the queue.";
  const inserted=(await as(U.ownerA,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id) values($1,$2,$3,$4) returning id",[schoolA,ticketA,body,U.ownerA])).rows[0];
  const row=(await root("select school_id,ticket_id,body,author_user_id from public.ticket_replies where id=$1",[inserted.id])).rows[0];
  assert.deepEqual(row,{school_id:schoolA,ticket_id:ticketA,body,author_user_id:U.ownerA});
 });
 test("database policy rejects spoofed authors and school-member platform flags",async()=>{
  await assert.rejects(as(U.ownerA,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id) values($1,$2,'Spoofed author',$3)",[schoolA,ticketA,U.ownerB]),error=>error.code==="42501");
  await assert.rejects(as(U.ownerA,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id,from_platform) values($1,$2,'Forged platform reply',$3,true)",[schoolA,ticketA,U.ownerA]),error=>error.code==="42501");
  assert.equal((await root("select count(*)::int n from public.ticket_replies where body in ('Spoofed author','Forged platform reply')")).rows[0].n,0);
 });
 test("platform administrator can write only a correctly attributed platform reply",async()=>{
  const inserted=(await as(U.platform,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id,from_platform) values($1,$2,'Platform response',$3,true) returning id",[schoolA,ticketA,U.platform])).rows[0];
  assert.deepEqual((await root("select school_id,ticket_id,author_user_id,from_platform from public.ticket_replies where id=$1",[inserted.id])).rows[0],{school_id:schoolA,ticket_id:ticketA,author_user_id:U.platform,from_platform:true});
  await assert.rejects(as(U.platform,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id,from_platform) values($1,$2,'Spoofed platform author',$3,true)",[schoolA,ticketA,U.ownerA]),error=>error.code==="42501");
 });
 test("restricted member cannot attach a reply to another school's ticket",async()=>{
  await assert.rejects(as(U.ownerA,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id) values($1,$2,'Cross tenant reply',$3)",[schoolB,ticketB,U.ownerA]),error=>error.code==="42501");
  // A school/ticket mismatch used to be caught by the foreign key (23503). Since S4-07 the
  // insert policy also requires that the ticket is one the author may SEE, which rejects the
  // same row earlier with 42501. Either layer is a refusal — what must not happen is that a
  // row is written, which the count below asserts.
  await assert.rejects(as(U.ownerA,"insert into public.ticket_replies(school_id,ticket_id,body,author_user_id) values($1,$2,'Mismatched tenant reply',$3)",[schoolA,ticketB,U.ownerA]),error=>error.code==="23503"||error.code==="42501");
  assert.equal((await root("select count(*)::int n from public.ticket_replies where body in ('Cross tenant reply','Mismatched tenant reply')")).rows[0].n,0);
 });
});
