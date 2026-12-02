import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const register=readFileSync("docs/remediation/MASTER_ISSUE_REGISTER_2026-12-02.md","utf8"),matrix=readFileSync("docs/remediation/ISSUE_TEST_TRACEABILITY_MATRIX_2026-12-02.md","utf8");
const ids=[...register.matchAll(/^\|(?:\s*\d+\s*\|)?\s*([A-Z]+-\d{3})\s*\|/gm)].map(m=>m[1]);
const sections=matrix.split(/^## /m).slice(1).map(chunk=>{const newline=chunk.indexOf("\n");return{id:chunk.slice(0,newline),body:chunk.slice(newline+1)}});
test("every permanent issue has exactly one traceability section",()=>{assert.equal(new Set(ids).size,ids.length,"register IDs must be unique");assert.equal(new Set(sections.map(s=>s.id)).size,sections.length,"matrix IDs must be unique");for(const id of ids)assert.equal(sections.filter(s=>s.id===id).length,1,`${id} must have one matrix section`);});
test("every traceability section records priority, finding, tests, actual evidence and allowed status",()=>{for(const {id,body} of sections){assert.match(body,/\*\*Priority:\*\*/i,`${id}: priority`);assert.match(body,/\*\*(?:Finding|Reproduction\/root cause):\*\*/i,`${id}: finding`);assert.match(body,/\*\*(?:Test file(?:s\/cases)?|Test files|Test cases|Tests):\*\*/i,`${id}: tests`);assert.match(body,/\*\*(?:Actual result(?: at commit)?|Refreshed validation):\*\*/i,`${id}: actual evidence`);assert.match(body,/\*\*Status:\*\* (?:RESOLVED|OPEN|BLOCKED — OWNER ACTION REQUIRED)/,`${id}: allowed status`);}});
