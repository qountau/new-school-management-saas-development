import assert from "node:assert/strict";
import {test} from "node:test";
import {classifyAuthFailure} from "../../src/lib/auth-errors.ts";
test("duplicate registration is classified without inspecting an email address",()=>assert.equal(classifyAuthFailure({code:"USER_ALREADY_EXISTS"}),"duplicate"));
test("SMTP configuration and transport failures remain distinct",()=>{assert.equal(classifyAuthFailure(new Error("Email delivery is unavailable: SMTP_HOST required")),"mail_configuration");assert.equal(classifyAuthFailure(Object.assign(new Error("connect ETIMEDOUT"),{code:"ETIMEDOUT"})),"mail_transport");});
test("auth schema/database failures are not misreported as duplicate accounts",()=>assert.equal(classifyAuthFailure(new Error('relation "better_auth.user" does not exist')),"database_schema"));
test("unknown failures fail as unexpected",()=>assert.equal(classifyAuthFailure(new Error("opaque")),"unexpected"));
