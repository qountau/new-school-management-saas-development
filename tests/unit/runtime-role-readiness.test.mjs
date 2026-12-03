import assert from "node:assert/strict";
import {test} from "node:test";
import {assessRuntimeRole,REQUIRED_RUNTIME_MEMBERSHIPS} from "../../scripts/lib/runtime-role-readiness.mts";
const membership=role=>({role,setRole:true,inherit:false,admin:false});
const safe=(overrides={})=>({login:"shuledesk_app",canLogin:true,inherit:false,superuser:false,createRole:false,createDb:false,replication:false,bypassRls:false,availableRoles:[...REQUIRED_RUNTIME_MEMBERSHIPS],memberships:REQUIRED_RUNTIME_MEMBERSHIPS.map(membership),...overrides});
test("runtime role preflight accepts exact explicit SET ROLE memberships",()=>assert.deepEqual(assessRuntimeRole(safe()),[{code:"ok"}]));
test("runtime role preflight distinguishes missing role and missing membership",()=>{
 const findings=assessRuntimeRole(safe({availableRoles:REQUIRED_RUNTIME_MEMBERSHIPS.filter(r=>r!=="sms_service"),memberships:REQUIRED_RUNTIME_MEMBERSHIPS.filter(r=>r!=="settlement_service").map(membership)}));
 assert.deepEqual(findings.filter(f=>f.code.startsWith("missing")),[{code:"missing_membership",role:"settlement_service"},{code:"missing_role",role:"sms_service"}]);
});
test("membership options require SET, disable inheritance, and forbid administration",()=>{
 const memberships=REQUIRED_RUNTIME_MEMBERSHIPS.map(membership);memberships[0]={role:"authenticated",setRole:false,inherit:true,admin:true};
 assert.deepEqual(assessRuntimeRole(safe({memberships})),[{code:"set_role_disabled",role:"authenticated"},{code:"membership_inherit_enabled",role:"authenticated"},{code:"membership_admin_enabled",role:"authenticated"}]);
});
test("runtime role preflight rejects role inheritance, elevation and unrelated memberships",()=>{
 const findings=assessRuntimeRole(safe({inherit:true,superuser:true,memberships:[...REQUIRED_RUNTIME_MEMBERSHIPS.map(membership),membership("better_auth_runtime")]}));
 assert.deepEqual(findings,[{code:"inherit_enabled"},{code:"elevated_privilege"},{code:"unexpected_membership",role:"better_auth_runtime"}]);
});
test("runtime role preflight rejects a non-login identity",()=>assert.deepEqual(assessRuntimeRole(safe({canLogin:false}))[0],{code:"runtime_login_missing"}));
