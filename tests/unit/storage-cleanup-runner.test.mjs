import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {describe,test} from "node:test";
import {executeCleanup} from "../../src/lib/storage/cleanup-runner.ts";

const old=new Date(Date.now()-48*3600_000);
function fixture(overrides={}){const calls=[];const mark=(name,value)=>async(...args)=>{calls.push([name,...args]);return typeof value==="function"?value(...args):value;};return{calls,deps:{
 acquireLease:mark("acquireLease","lease"),releaseLease:mark("releaseLease"),startRun:mark("startRun",7),finishRun:mark("finishRun"),
 peekDeletions:mark("peekDeletions",[{id:"d1",school_id:"s",storage_path:"uploads/s/dead.pdf"}]),claimDeletions:mark("claimDeletions",[{id:"d1",school_id:"s",storage_path:"uploads/s/dead.pdf"}]),finishDeletion:mark("finishDeletion"),
 getCursor:mark("getCursor","cursor-a"),advanceCursor:mark("advanceCursor"),listPage:mark("listPage",{objects:[{key:"uploads/s/orphan.pdf",size:1,lastModified:old}],nextToken:"cursor-b"}),
 referencedPaths:mark("referencedPaths",[]),remove:mark("remove"),...overrides}};}

describe("R2 cleanup execution",()=>{
 test("dry-run performs no destructive or persistent write, even with retries and orphans",async()=>{const f=fixture();const r=await executeCleanup(f.deps,true,24);assert.equal(r.counts.orphans,1);assert.equal(r.counts.deletionRetries,1);const names=f.calls.map((x)=>x[0]);for(const forbidden of ["acquireLease","releaseLease","startRun","finishRun","claimDeletions","finishDeletion","remove","advanceCursor"])assert.equal(names.includes(forbidden),false,forbidden);assert.deepEqual(names,["peekDeletions","getCursor","listPage","referencedPaths"]);});
 test("route executes every dry-run database dependency in a read-only transaction",()=>{const route=readFileSync("src/app/api/cron/r2-cleanup/route.ts","utf8");assert.match(route,/readOnly\?"begin read only":"begin"/);assert.match(route,/peekDeletions:[^\n]+\[limit\],true/);assert.match(route,/getCursor:[^\n]+readonlyValue/);assert.match(route,/referencedPaths:[^\n]+\[keys\],true/);});
 test("normal run claims retries, removes objects, finalizes, advances cursor and audits",async()=>{const f=fixture();const r=await executeCleanup(f.deps,false,24);assert.equal(r.counts.deleted,1);for(const expected of ["acquireLease","startRun","claimDeletions","finishDeletion","remove","advanceCursor","finishRun","releaseLease"])assert.ok(f.calls.some((x)=>x[0]===expected),expected);});
 test("partial deletion failure is retained and reported",async()=>{let n=0;const f=fixture({remove:async()=>{n++;if(n===1)throw Object.assign(new Error("no"),{name:"R2Error"});}});const r=await executeCleanup(f.deps,false,24);assert.equal(r.counts.failures,1);assert.ok(f.calls.some((x)=>x[0]==="finishDeletion"&&x[2]===false&&x[3]==="R2Error"));assert.ok(f.calls.some((x)=>x[0]==="finishRun"&&x[3]==="partial"));});
 test("lease contention skips all work",async()=>{const f=fixture({acquireLease:async()=>null});const r=await executeCleanup(f.deps,false,24);assert.equal(r.skipped,true);assert.deepEqual(f.calls,[]);});
});
