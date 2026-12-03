import assert from "node:assert/strict";
import {test} from "node:test";
import {logWorkerFailure,workerFailure} from "../../src/lib/worker-error.ts";
test("worker failures expose only stable categories and allowlisted SQLSTATE",()=>{
 const secret="postgres://owner:password@private/student";assert.deepEqual(workerFailure("invoices",{code:"23505",message:secret,detail:"phone +255700000000"}),{worker:"invoices",category:"internal-failure"});
 assert.deepEqual(workerFailure("reminders",{code:"40P01",message:secret}),{worker:"reminders",category:"database-contention",sqlstate:"40P01"});
});
test("worker logging never serializes raw errors, recipients, messages, or credentials",()=>{
 const calls=[];const original=console.error;console.error=(...args)=>calls.push(args);
 try{logWorkerFailure("late-fees",{name:"DatabaseError",code:"XX000",message:"postgres://u:p@host/db recipient +255700000000 body secret"});}finally{console.error=original;}
 const rendered=JSON.stringify(calls);assert.doesNotMatch(rendered,/postgres|255700000000|body secret|XX000/);assert.match(rendered,/internal-failure/);
});
