import assert from "node:assert/strict";
import {test} from "node:test";
import {assessRuntimeRole,REQUIRED_RUNTIME_MEMBERSHIPS} from "../../scripts/lib/runtime-role-readiness.mts";
const safe=(overrides={})=>({login:"shuledesk_app",canLogin:true,inherit:false,superuser:false,createRole:false,createDb:false,replication:false,bypassRls:false,availableRoles:[...REQUIRED_RUNTIME_MEMBERSHIPS],memberships:[...REQUIRED_RUNTIME_MEMBERSHIPS],...overrides});
test("runtime role preflight accepts only the exact NOINHERIT least-privilege contract",()=>assert.deepEqual(assessRuntimeRole(safe()),[{code:"ok"}]));
test("runtime role preflight distinguishes missing role and missing membership",()=>{
 assert.deepEqual(assessRuntimeRole(safe({availableRoles:REQUIRED_RUNTIME_MEMBERSHIPS.filter(r=>r!=="sms_service"),memberships:REQUIRED_RUNTIME_MEMBERSHIPS.filter(r=>r!=="settlement_service"),})).filter(f=>f.code.startsWith("missing")),[{code:"missing_membership",role:"settlement_service"},{code:"missing_role",role:"sms_service"}]);
});
test("runtime role preflight rejects inheritance, elevation and unrelated memberships",()=>{
 const codes=assessRuntimeRole(safe({inherit:true,superuser:true,memberships:[...REQUIRED_RUNTIME_MEMBERSHIPS,"better_auth_runtime"]}));
 assert.deepEqual(codes,[{code:"inherit_enabled"},{code:"elevated_privilege"},{code:"unexpected_membership",role:"better_auth_runtime"}]);
});
test("runtime role preflight rejects a non-login identity",()=>assert.deepEqual(assessRuntimeRole(safe({canLogin:false}))[0],{code:"runtime_login_missing"}));
