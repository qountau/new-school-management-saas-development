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

test("active documents retain historical baseline and identify the current post-PR13 baseline",()=>{
 for(const path of ["docs/remediation/ENGINEERING_BASELINE_2026-12-02.md","docs/remediation/ARCHITECTURE_AND_DEPENDENCY_MAP.md"]){assert.equal(existsSync(path),true,path);const content=readFileSync(path,"utf8");assert.match(content,/a19b2b769dafcedbd873537b155366e372a0fef2/,`${path}: historical merged baseline`);assert.match(content,/58/,`${path}: current branch migration count`);assert.match(content,/e4aac404049e7caf02ad09ca92431b2324d12f68/,`${path}: current master baseline`);assert.match(content,/942acc8d40d52430c814203e5b3d847edad6866a/,`${path}: current master tree`);assert.match(content,/47059681104/,`${path}: post-merge master evidence`);assert.doesNotMatch(content,/PR #7[^\n]*(?:unmerged|intentionally left)/i,`${path}: stale PR status`);}
});
