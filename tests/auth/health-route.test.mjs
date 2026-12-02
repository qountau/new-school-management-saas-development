import assert from "node:assert/strict";
import {after,test} from "node:test";
import {GET} from "../../src/app/api/health/route.ts";
import {pool} from "../../src/db/index.ts";
import {authPool} from "../../src/db/auth.ts";
import {databaseTarget} from "../../src/lib/database-target.ts";
const original={fingerprint:process.env.DATABASE_TARGET_FINGERPRINT,role:process.env.AUTH_DB_ROLE};
after(async()=>{if(original.fingerprint===undefined)delete process.env.DATABASE_TARGET_FINGERPRINT;else process.env.DATABASE_TARGET_FINGERPRINT=original.fingerprint;if(original.role===undefined)delete process.env.AUTH_DB_ROLE;else process.env.AUTH_DB_ROLE=original.role;await Promise.all([pool.end(),authPool.end()]);});

test("health route verifies both database pools and returns only sanitized readiness categories",async()=>{process.env.DATABASE_TARGET_FINGERPRINT=databaseTarget(process.env.DATABASE_URL).fingerprint;process.env.AUTH_DB_ROLE="better_auth_runtime";const response=await GET();assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");const body=await response.json();assert.equal(body.checks.application_database.status,"ok");assert.equal(body.checks.authentication_database.status,"ok");assert.equal(body.checks.database_target.status,"ok");assert.ok(["healthy","degraded"].includes(body.status));const serialized=JSON.stringify(body);for(const forbidden of ["postgres://","postgresql://","password","127.0.0.1:5434","ci-auth-only"])assert.equal(serialized.includes(forbidden),false,forbidden);});
test("health route fails closed on target fingerprint mismatch",async()=>{process.env.DATABASE_TARGET_FINGERPRINT="0".repeat(64);const response=await GET();assert.equal(response.status,503);const body=await response.json();assert.deepEqual(body.checks.database_target,{status:"error",code:"expected_mismatch"});assert.equal(body.status,"unhealthy");});
test("health route fails closed when authentication uses an unexpected role",async()=>{process.env.DATABASE_TARGET_FINGERPRINT=databaseTarget(process.env.DATABASE_URL).fingerprint;process.env.AUTH_DB_ROLE="wrong_auth_role";const response=await GET();assert.equal(response.status,503);const body=await response.json();assert.deepEqual(body.checks.authentication_database,{status:"error",code:"unexpected_role"});assert.equal(body.status,"unhealthy");});
