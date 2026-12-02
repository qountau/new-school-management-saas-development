import assert from "node:assert/strict";
import {test} from "node:test";
import {canProvisionSchool,selfServiceSchoolRegistrationEnabled} from "../../src/lib/onboarding-policy.ts";

test("self-service policy fails closed unless the stored value is exactly on",()=>{
 for(const value of [undefined,null,"","off","ON","true"," on ","invalid"])assert.equal(selfServiceSchoolRegistrationEnabled(value),false,String(value));
 assert.equal(selfServiceSchoolRegistrationEnabled("on"),true);
});

test("application provisioning policy permits platform admins without relying on the setting",async()=>{
 let reads=0;assert.equal(await canProvisionSchool({userId:"platform",isPlatformAdmin:true},async()=>{reads++;return"off";}),true);assert.equal(reads,0);
});

test("ordinary users require explicit self-service enablement",async()=>{
 const identity={userId:"ordinary",isPlatformAdmin:false};
 assert.equal(await canProvisionSchool(identity,async()=>"on"),true);
 for(const value of [null,"off","invalid"])assert.equal(await canProvisionSchool(identity,async()=>value),false);
});

test("onboarding page and action both call the shared policy",async()=>{
 const {readFile}=await import("node:fs/promises");
 for(const file of ["src/app/onboarding/page.tsx","src/app/onboarding/actions.ts"]){const source=await readFile(file,"utf8");assert.match(source,/canProvisionSchool\(ctx\)/,file);}
});
