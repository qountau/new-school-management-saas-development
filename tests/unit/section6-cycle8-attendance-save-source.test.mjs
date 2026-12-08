/**
 * Section 6, cycle 8 — the register submit must not write marks for students who left the class.
 *
 * `saveAttendance` is a `server-only` DAL module, so it cannot be called from a unit test. What is
 * checked here is the shape of the code that decides which ids are written: the submitted ids are
 * intersected with a freshly re-read enrolment list, and the difference is reported rather than
 * silently dropped. Without that intersection the action would attempt a write the database now
 * refuses (S6-12), and a single stale id would fail the whole register.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const src = fs.readFileSync(path.join(process.cwd(), "src/dal/attendance.ts"), "utf8");
const fn = (() => {
  const start = src.indexOf("export async function saveAttendance");
  assert.ok(start > -1, "saveAttendance is missing");
  return src.slice(start, src.indexOf("\n}\n", start));
})();

test("S6C8U-1 the submitted ids are filtered against a re-read enrolment list", () => {
  assert.match(fn, /const allowedIds = new Set\(/, "saveAttendance no longer builds a set of permitted students");
  assert.match(fn, /submitted\.filter\(\(id\) => allowedIds\.has\(id\)\)/,
    "the submitted ids are written without being checked against current enrolments");
});

test("S6C8U-2 the number of skipped students is returned, not discarded", () => {
  assert.match(fn, /skipped/, "saveAttendance does not report how many marks it skipped");
  assert.match(fn, /return \{ saved: ids\.length, skipped \}/, "saveAttendance's result shape changed without updating the message");
});

test("S6C8U-3 the action tells the teacher when some students were skipped", () => {
  const action = fs.readFileSync(path.join(process.cwd(), "src/app/(app)/attendance/actions.ts"), "utf8");
  assert.match(action, /result\.skipped > 0/, "the action reports success even when marks were skipped");
  assert.match(action, /att\.partiallySaved/, "the action has no localized partial-success message");
});

test("S6C8U-4 no student id from the form is written outside the filtered set", () => {
  // The loop must iterate `ids`, and the insert must use the loop variable, not `entries` directly.
  assert.match(fn, /for \(const id of ids\)/, "the write loop no longer uses the filtered id list");
  const loop = fn.slice(fn.indexOf("for (const id of ids)"));
  assert.match(loop, /\[s, sess!\.id, id, entries\[id\], note\]/, "the insert no longer writes the filtered id");
  assert.ok(!/for \(const id of submitted\)/.test(fn), "the unfiltered submitted list is being written");
});
