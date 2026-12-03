import assert from "node:assert/strict";
import {existsSync,readFileSync} from "node:fs";
import {test} from "node:test";
const registerPath="docs/remediation/MASTER_ISSUE_REGISTER_2026-12-02.md",matrixPath="docs/remediation/ISSUE_TEST_TRACEABILITY_MATRIX_2026-12-02.md";
const register=readFileSync(registerPath,"utf8"),matrix=readFileSync(matrixPath,"utf8");
const idPattern="[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\\d{3}";
const ids=[...register.matchAll(new RegExp(`^\\|(?:\\s*\\d+\\s*\\|)?\\s*(${idPattern})\\s*\\|`,"gm"))].map(m=>m[1]);
const sections=matrix.split(/^## /m).slice(1).map(chunk=>{const newline=chunk.indexOf("\n");return{id:chunk.slice(0,newline).trim(),body:chunk.slice(newline+1)}});

test("register and traceability matrix contain the same unique permanent IDs",()=>{
 assert.equal(new Set(ids).size,ids.length,"register IDs must be unique");
 assert.equal(new Set(sections.map(section=>section.id)).size,sections.length,"matrix IDs must be unique");
 assert.deepEqual([...new Set(sections.map(section=>section.id))].sort(),[...new Set(ids)].sort(),"register/matrix ID sets must match exactly");
});

test("every traceability section records implementation, focused tests, evidence and supported status",()=>{for(const {id,body} of sections){
 assert.match(body,/\*\*Priority:\*\*/i,`${id}: priority`);
 assert.match(body,/\*\*(?:Finding|Reproduction\/root cause):\*\*/i,`${id}: finding`);
 assert.match(body,/\*\*(?:Implementation|Implemented fix|Plan\/implementation):\*\*/i,`${id}: implementation`);
 assert.match(body,/\*\*(?:Test file(?:s\/cases)?|Test files|Test cases|Tests):\*\*/i,`${id}: tests`);
 assert.match(body,/\*\*(?:Actual result(?: at commit)?|Refreshed validation):\*\*/i,`${id}: actual evidence`);
 assert.match(body,/\*\*(?:Security\/independent review|Regression\/security review|Security review|Regression\/independent review):\*\*/i,`${id}: security review`);
 assert.match(body,/\*\*Status:\*\* (?:RESOLVED|OPEN|BLOCKED — OWNER ACTION REQUIRED)/,`${id}: allowed status`);
}});

test("historical evidence remains available after baseline advances",()=>{
 for(const path of ["docs/remediation/ENGINEERING_BASELINE_2026-12-02.md","docs/remediation/ARCHITECTURE_AND_DEPENDENCY_MAP.md"]){assert.equal(existsSync(path),true,path);const content=readFileSync(path,"utf8");assert.match(content,/a19b2b769dafcedbd873537b155366e372a0fef2/,`${path}: historical merged baseline`);assert.match(content,/58/,`${path}: historical migration count`);assert.match(content,/1691ebd494fe693115baa0613a2df9d2c4757861/,`${path}: historical master baseline`);assert.match(content,/d41fc96af20b3d06f19c601a6a567ca241b34052/,`${path}: historical master tree`);assert.match(content,/47065029004/,`${path}: post-merge historical evidence`);assert.doesNotMatch(content,/PR #7[^\n]*(?:unmerged|intentionally left)/i,`${path}: stale PR status`);}
});

test("all active remediation records identify the post-PR21 baseline and migrations 66 through 67",()=>{
 const active=["MASTER_REMEDIATION_REGISTER.md","REMEDIATION_PROGRESS.md","FEATURE_PRESERVATION_REGISTER.md","ENGINEERING_DECISIONS.md","ARCHITECTURE_AND_DEPENDENCY_MAP.md","FINAL_ENGINEERING_VERIFICATION_REPORT.md"];
 for(const name of active){const content=readFileSync(`docs/remediation/${name}`,"utf8");assert.match(content,/34efb1d524fc95f8566df4118aba4279206d9072/,`${name}: current baseline`);assert.match(content,/migrations 66[–-]67|67 migrations/i,`${name}: forward migration inventory`);assert.match(content,/migrations 1[–-]65|65 immutable/i,`${name}: immutable baseline`);}
});

test("current master register has unique sequence numbers, IDs and allowed statuses",()=>{
 const content=readFileSync("docs/remediation/MASTER_REMEDIATION_REGISTER.md","utf8");const table=content.slice(content.indexOf("## Sequential issue register"),content.indexOf("## Historical issue retention"));
 const rows=[...table.matchAll(/^\|\s*(\d+)\s*\|\s*([A-Z0-9-]+)\s*\|/gm)];const seq=rows.map(r=>r[1]),currentIds=rows.map(r=>r[2]);assert.equal(new Set(seq).size,seq.length,"sequence numbers must be unique");assert.equal(new Set(currentIds).size,currentIds.length,"current issue IDs must be unique");
 const statuses=[...table.matchAll(/\|\s*(NOT STARTED|INVESTIGATING|ROOT CAUSE CONFIRMED|IMPLEMENTING|IMPLEMENTED — NOT VERIFIED|VERIFICATION FAILED|BLOCKED — EXTERNAL ACCESS REQUIRED|VERIFIED COMPLETE)\s*\|/g)];assert.equal(statuses.length,rows.length,"every issue must use an allowed status");
});
