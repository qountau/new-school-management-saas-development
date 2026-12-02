import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import net from "node:net";
import {after,before,test} from "node:test";
import {createOTP} from "@better-auth/utils/otp";
import {base32} from "@better-auth/utils/base32";
import pg from "pg";
import {auth} from "../../src/lib/better-auth.ts";
import {authPool} from "../../src/db/auth.ts";

let smtp;
const root=new pg.Client({connectionString:process.env.DATABASE_URL});
const email=`http-${randomUUID()}@test.local`,oldPassword="Lifecycle-Test-Password-42!";let password=oldPassword,userId;
before(async()=>{smtp=net.createServer(socket=>{socket.setEncoding("utf8");socket.write("220 test\r\n");let buffer="",data=false;socket.on("data",chunk=>{buffer+=chunk;while(buffer.includes("\r\n")){const i=buffer.indexOf("\r\n"),line=buffer.slice(0,i);buffer=buffer.slice(i+2);if(data){if(line==="."){data=false;socket.write("250 queued\r\n");}continue;}const cmd=line.toUpperCase();if(cmd.startsWith("EHLO"))socket.write("250-test\r\n250 AUTH PLAIN\r\n");else if(cmd.startsWith("AUTH"))socket.write("235 authenticated\r\n");else if(cmd.startsWith("MAIL")||cmd.startsWith("RCPT"))socket.write("250 ok\r\n");else if(cmd==="DATA"){data=true;socket.write("354 go\r\n");}else if(cmd==="QUIT"){socket.write("221 bye\r\n");socket.end();}}});});await new Promise((resolve,reject)=>{smtp.once("error",reject);smtp.listen(0,"127.0.0.1",resolve);});Object.assign(process.env,{SMTP_HOST:"127.0.0.1",SMTP_PORT:String(smtp.address().port),SMTP_USER:"mailer",SMTP_PASSWORD:"test-password",MAIL_FROM:"ShuleDesk <noreply@example.invalid>"});await root.connect();});
after(async()=>{if(userId){await root.query('delete from better_auth."user" where id=$1',[userId]).catch(()=>{});await root.query('delete from auth.users where id=$1',[userId]).catch(()=>{});}await Promise.all([root.end(),authPool.end(),new Promise(resolve=>smtp.close(resolve))]);});
const call=(path,body,cookie)=>auth.handler(new Request(`https://example.invalid/api/auth${path}`,{method:body?"POST":"GET",headers:{origin:"https://example.invalid",...(body?{"content-type":"application/json"}:{}),...(cookie?{cookie}:{})},body:body?JSON.stringify(body):undefined}));
const cookieOf=response=>{const values=response.headers.getSetCookie?.()??[];if(values.length)return values.map(value=>value.split(";",1)[0]).join("; ");return response.headers.get("set-cookie")?.match(/([^;,\s]*better-auth[^=]*=[^;,]+)/g)?.join("; ")??"";};

test("HTTP auth lifecycle enforces verification, recovery, sessions, TOTP replay, recovery-code reuse and protected MFA disable",async()=>{
 let response=await call("/sign-up/email",{email,password,name:"HTTP Lifecycle"});assert.equal(response.status,200);const signup=await response.json();userId=signup.user.id;
 response=await call("/sign-in/email",{email,password});assert.equal(response.status,403,"unverified identity cannot sign in");
 await root.query('delete from better_auth."rateLimit"');
 await root.query('update better_auth."user" set "emailVerified"=true where id=$1',[userId]);
 const resetToken=randomUUID(),ctx=await auth.$context;await ctx.internalAdapter.createVerificationValue({identifier:`reset-password:${resetToken}`,value:userId,expiresAt:new Date(Date.now()+60_000)});password="Replacement-Password-84!";
 response=await call("/reset-password",{token:resetToken,newPassword:password});assert.equal(response.status,200);response=await call("/reset-password",{token:resetToken,newPassword:"Other-Password-99!"});assert.notEqual(response.status,200,"password reset token is single-use");
 await root.query('delete from better_auth."rateLimit"');response=await call("/sign-in/email",{email,password:oldPassword});assert.notEqual(response.status,200,"old password is rejected after reset");await root.query('delete from better_auth."rateLimit"');
 response=await call("/sign-in/email",{email,password});assert.equal(response.status,200);let cookie=cookieOf(response);assert.ok(cookie,"sign-in creates a cookie session");
 response=await call("/get-session",undefined,cookie);assert.equal(response.status,200);assert.equal((await response.json()).user.id,userId);
 response=await call("/two-factor/enable",{password},cookie);assert.equal(response.status,200);cookie=cookieOf(response)||cookie;const enabled=await response.json();assert.equal(enabled.method,"totp");assert.ok(enabled.backupCodes.length>=1);const secret=new URL(enabled.totpURI).searchParams.get("secret");assert.ok(secret);
 const otp=createOTP(base32.decode(secret),{digits:6,period:30});const setupCode=await otp.totp();response=await call("/two-factor/verify-totp",{code:setupCode,trustDevice:false},cookie);assert.equal(response.status,200,await response.text());cookie=cookieOf(response)||cookie;
 await call("/sign-out",{},cookie);response=await call("/sign-in/email",{email,password});assert.equal(response.status,200);let challenge=await response.json();assert.equal(challenge.twoFactorRedirect,true);let challengeCookie=cookieOf(response);assert.ok(challengeCookie);const code=await otp.hotp(Math.floor(Date.now()/30_000)+1);
 response=await call("/two-factor/verify-totp",{code,trustDevice:false},challengeCookie);assert.equal(response.status,200,"TOTP completes the MFA sign-in");cookie=cookieOf(response);assert.ok(cookie);
 await call("/sign-out",{},cookie);response=await call("/sign-in/email",{email,password});challengeCookie=cookieOf(response);response=await call("/two-factor/verify-totp",{code,trustDevice:false},challengeCookie);assert.notEqual(response.status,200,"a TOTP code cannot be replayed for another sign-in");
 await root.query('delete from better_auth."rateLimit"');response=await call("/sign-in/email",{email,password});challengeCookie=cookieOf(response);response=await call("/two-factor/verify-backup-code",{code:enabled.backupCodes[0],trustDevice:false},challengeCookie);assert.equal(response.status,200,"recovery code completes MFA");cookie=cookieOf(response);
 await call("/sign-out",{},cookie);await root.query('delete from better_auth."rateLimit"');response=await call("/sign-in/email",{email,password});challengeCookie=cookieOf(response);response=await call("/two-factor/verify-backup-code",{code:enabled.backupCodes[0],trustDevice:false},challengeCookie);assert.notEqual(response.status,200,"recovery code is single-use");
 await root.query('delete from better_auth."rateLimit"');response=await call("/sign-in/email",{email,password});challengeCookie=cookieOf(response);response=await call("/two-factor/verify-backup-code",{code:enabled.backupCodes[1],trustDevice:false},challengeCookie);assert.equal(response.status,200);cookie=cookieOf(response);
 response=await call("/two-factor/disable",{password:"Wrong-Password-42!"},cookie);assert.notEqual(response.status,200,"MFA cannot be disabled with the wrong password");response=await call("/two-factor/disable",{password},cookie);assert.equal(response.status,200,"fresh authenticated user can disable MFA with the password");cookie=cookieOf(response)||cookie;
 await call("/sign-out",{},cookie);await root.query('delete from better_auth."rateLimit"');response=await call("/sign-in/email",{email,password});assert.equal((await response.json()).twoFactorRedirect,undefined,"disabled MFA no longer challenges sign-in");
});
