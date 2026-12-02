import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after,before,test} from "node:test";
import pg from "pg";
import {auth} from "../../src/lib/better-auth.ts";
import {authPool} from "../../src/db/auth.ts";
const root=new pg.Client({connectionString:process.env.DATABASE_URL});let userId;
before(()=>root.connect());after(async()=>{if(userId)await root.query('delete from auth.users where id=$1',[userId]).catch(()=>{});await Promise.all([root.end(),authPool.end()]);});
test("Better Auth adapter uses the migrated schema for user, session and verification lifecycle",async()=>{
 const ctx=await auth.$context;const email=`adapter-${randomUUID()}@test.local`;
 const user=await ctx.internalAdapter.createUser({email,name:"Adapter Test"},"sign-up");userId=user.id;
 assert.equal((await ctx.internalAdapter.findUserByEmail(email))?.user.id,user.id);
 assert.equal((await root.query("select count(*)::int n from auth.users where id=$1",[user.id])).rows[0].n,1,"identity bridge ran");
 const session=await ctx.internalAdapter.createSession(user.id,false);assert.equal((await ctx.internalAdapter.findSession(session.token))?.user.id,user.id);
 const identifier=`verify-${randomUUID()}`;await ctx.internalAdapter.createVerificationValue({identifier,value:"opaque-test-value",expiresAt:new Date(Date.now()+60_000)});
 assert.equal((await ctx.internalAdapter.consumeVerificationValue(identifier))?.value,"opaque-test-value");assert.equal(await ctx.internalAdapter.consumeVerificationValue(identifier),null,"verification token is single-use");
 await ctx.internalAdapter.deleteSession(session.token);assert.equal(await ctx.internalAdapter.findSession(session.token),null);
 await ctx.internalAdapter.deleteUser(user.id);
});
