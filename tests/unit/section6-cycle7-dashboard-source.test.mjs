/**
 * Section 6, cycle 7 — the db test above proves the QUERY is right; this proves the query is the
 * one the dashboard SHIPS. Without it, `src/dal/dashboard.ts` could drift back to counting
 * `students.status` while the test keeps passing against a copy of the SQL.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const dal = readFileSync("src/dal/dashboard.ts", "utf8");

/**
 * Extract the statement assigned to `snap.<field>`, backtick-quoted SQL included.
 * A naive /snap\.students = \(await one[\s\S]*?\)/ stops at the `)` inside `one<{ n: number }>`
 * and yields a fragment of the generic parameter instead of the query.
 */
function assignedSql(field) {
  const start = dal.indexOf(`snap.${field} = `);
  assert.ok(start >= 0, `snap.${field} is not assigned in dashboard.ts`);
  const end = dal.indexOf("));", start);
  assert.ok(end > start, `could not find the end of snap.${field}`);
  return dal.slice(start, end);
}

test("S6C7-5 the enrolled-students card counts enrolments, not student status", () => {
  const q = assignedSql("students");
  assert.match(q, /student_enrollments/, "the card does not read enrolments");
  assert.match(q, /is_current/, "the card does not restrict to the current academic year");
  assert.match(q, /status\s*=\s*'enrolled'/, "the card does not require an active enrolment");
  assert.ok(!/from public\.students where school_id = \$1 and status/.test(q),
    "the card counts student status again — the disagreement with the chart is back");
});

test("S6C7-6 the card and the chart restrict the population the same way", () => {
  // Both must join the current academic year on the same key and require status='enrolled'.
  const card = assignedSql("students");
  const chart = assignedSql("byClass");
  for (const [name, q] of [["card", card], ["chart", chart]]) {
    assert.match(q, /y\.is_current/, `${name} does not restrict to the current year`);
    assert.match(q, /e\.status\s*=\s*'enrolled'/, `${name} does not require an active enrolment`);
  }
});
