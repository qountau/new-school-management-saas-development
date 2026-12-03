import assert from "node:assert/strict";
import {test} from "node:test";
import {assertStudentOperation} from "../../src/lib/student-authorization.ts";
const ctx=(permissions=[],roles=[])=>({perms:new Set(permissions),roles});
test("staff operations require their exact data-specific permission",()=>{
 for(const [operation,permission] of [["create","students.create"],["guardians","guardians.manage"],["attendance","attendance.view"],["documents","documents.view"]]){
  assert.throws(()=>assertStudentOperation(ctx(),operation),e=>e.code==="42501");
  assert.doesNotThrow(()=>assertStudentOperation(ctx([permission]),operation));
 }
});
test("linked portal roles can read linked categories but cannot create",()=>{
 for(const role of ["parent","student"]){for(const operation of ["view","guardians","attendance","documents"])assert.doesNotThrow(()=>assertStudentOperation(ctx([], [role]),operation));assert.throws(()=>assertStudentOperation(ctx([], [role]),"create"),e=>e.code==="42501");}
});
test("authorization failure happens synchronously before a database callback can run",()=>{let databaseTouched=false;assert.throws(()=>{assertStudentOperation(ctx(),"documents");databaseTouched=true;},e=>e.code==="42501");assert.equal(databaseTouched,false);});
