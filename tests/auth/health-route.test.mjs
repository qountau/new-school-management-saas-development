import assert from "node:assert/strict";
import {after,test} from "node:test";
import {GET} from "../../src/app/api/health/route.ts";
import {pool} from "../../src/db/index.ts";
import {authPool} from "../../src/db/auth.ts";
import {databaseTarget} from "../../src/lib/database-target.ts";
const names=["DATABASE_TARGET_FINGERPRINT","AUTH_DB_ROLE","SMTP_HOST","SMTP_PORT","SMTP_USER","SMTP_PASSWORD","MAIL_FROM"];
const original=Object.fromEntries(names.map(name=>[name,process.env[name]]));
const setMail=()=>Object.assign(process.env,{SMTP_HOST:"smtp.example.invalid",SMTP_PORT:"587",SMTP_USER:"mailer",SMTP_PASSWORD:"test-only",MAIL_FROM:"mail@example.invalid"});
after(async()=>{for(const [name,value] of Object.entries(original)){if(value===undefined)delete process.env[name];else process.env[name]=value;}await Promise.all([pool.end(),authPool.end()]);});

test("health route verifies databases and mandatory mail without exposing configuration",async()=>{setMail();process.env.DATABASE_TARGET_FINGERPRINT=databaseTarget(process.env.DATABASE_URL).fingerprint;process.env.AUTH_DB_ROLE="better_auth_runtime";const response=await GET();assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");const body=await response.json();assert.equal(body.checks.application_database.status,"ok");assert.equal(body.checks.authentication_database.status,"ok");assert.equal(body.checks.database_target.status,"ok");assert.equal(body.checks.mail.status,"ok");assert.ok(["healthy","degraded"].includes(body.status));const serialized=JSON.stringify(body);for(const forbidden of ["postgres://","postgresql://","password","127.0.0.1:5434","ci-auth-only","smtp.example","test-only"])assert.equal(serialized.includes(forbidden),false,forbidden);});
test("health route fails closed when mandatory auth mail is missing",async()=>{setMail();delete process.env.SMTP_PASSWORD;const response=await GET();assert.equal(response.status,503);const body=await response.json();assert.deepEqual(body.checks.mail,{status:"error",code:"missing_configuration"});assert.equal(body.status,"unhealthy");});
test("health route fails closed on target fingerprint mismatch",async()=>{setMail();process.env.DATABASE_TARGET_FINGERPRINT="0".repeat(64);const response=await GET();assert.equal(response.status,503);const body=await response.json();assert.deepEqual(body.checks.database_target,{status:"error",code:"expected_mismatch"});assert.equal(body.status,"unhealthy");});
test("health route fails closed when authentication uses an unexpected role",async()=>{setMail();process.env.DATABASE_TARGET_FINGERPRINT=databaseTarget(process.env.DATABASE_URL).fingerprint;process.env.AUTH_DB_ROLE="wrong_auth_role";const response=await GET();assert.equal(response.status,503);const body=await response.json();assert.deepEqual(body.checks.authentication_database,{status:"error",code:"unexpected_role"});assert.equal(body.status,"unhealthy");});
