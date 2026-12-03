import assert from "node:assert/strict";
import {test} from "node:test";
import {executeSmsProviderAttempt,SmsOutcomePersistenceError} from "../../src/lib/sms/provider-attempt.ts";
test("provider acceptance is persisted once as accepted",async()=>{const seen=[];const out=await executeSmsProviderAttempt({send:async()=>({requestId:"req-1"}),classify:()=>"ambiguous",persist:async x=>seen.push(x)});assert.deepEqual(out,{state:"accepted",providerId:"req-1"});assert.deepEqual(seen,[out]);});
test("definite rejection and uncertain transport outcomes remain distinct",async()=>{
 for(const state of ["rejected","ambiguous"]){const seen=[];const out=await executeSmsProviderAttempt({send:async()=>{throw new Error(state)},classify:()=>state,persist:async x=>seen.push(x)});assert.equal(out.state,state);assert.deepEqual(seen,[out]);}
});
test("database failure after acceptance never reclassifies or attempts a rejection report",async()=>{let reports=0;await assert.rejects(executeSmsProviderAttempt({send:async()=>({requestId:"accepted-42"}),classify:()=>"rejected",persist:async()=>{reports++;throw new Error("database unavailable")}}),e=>e instanceof SmsOutcomePersistenceError&&e.providerOutcome.state==="accepted"&&e.providerOutcome.providerId==="accepted-42");assert.equal(reports,1);});
test("database failure after rejection preserves the known rejection",async()=>{await assert.rejects(executeSmsProviderAttempt({send:async()=>{throw new Error("400")},classify:()=>"rejected",persist:async()=>{throw new Error("database unavailable")}}),e=>e instanceof SmsOutcomePersistenceError&&e.providerOutcome.state==="rejected");});
