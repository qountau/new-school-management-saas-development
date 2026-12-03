import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const source=readFileSync("src/dal/students.ts","utf8");
test("student DAL applies data-specific permissions before database access",()=>{assert.match(source,/studentFormOptions[\s\S]{0,120}requirePermission\(ctx,"students\.create"\)/);assert.match(source,/createStudent[\s\S]{0,180}requirePermission\(ctx,"students\.create"\)/);assert.match(source,/studentGuardians[\s\S]{0,120}requirePermission\(ctx,"guardians\.manage",true\)/);assert.match(source,/studentAttendance[\s\S]{0,120}requirePermission\(ctx,"attendance\.view",true\)/);assert.match(source,/studentDocuments[\s\S]{0,120}requirePermission\(ctx,"documents\.view",true\)/);});
