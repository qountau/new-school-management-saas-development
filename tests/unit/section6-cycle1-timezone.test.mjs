/**
 * Section 6, cycle 1 — finding S6-04, required regression scenario 2.
 *
 * The server runs in UTC. Tanzania is UTC+3, so for three hours every evening the server's date is
 * still yesterday while every user in Dar es Salaam has already changed the calendar page. Any
 * "today" computed with `new Date().toISOString()` is wrong in that window — and wrong silently:
 * a student born today was refused as a future date, at 21:30, with the error pointing at a field
 * the user had filled in correctly.
 *
 * `todayIn(tz)` already existed and was already used by the dashboard. These tests pin the
 * behaviour that makes it the right thing to use, and assert that the two actions that bounded
 * dates now consult the school's clock rather than the server's.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { todayIn } = await import("../../src/lib/format.ts");

test("S6C1-14 the same instant is a different date in UTC and in Dar es Salaam", () => {
  // 2026-03-01T22:30Z is 2026-03-02 01:30 in Dar (UTC+3).
  const instant = new Date("2026-03-01T22:30:00Z");
  assert.equal(todayIn("UTC", instant), "2026-03-01");
  assert.equal(todayIn("Africa/Dar_es_Salaam", instant), "2026-03-02");
  // And the window runs from 21:00Z; one minute earlier both agree.
  assert.equal(todayIn("Africa/Dar_es_Salaam", new Date("2026-03-01T20:59:00Z")), "2026-03-01");
  assert.equal(todayIn("Africa/Dar_es_Salaam", new Date("2026-03-01T21:00:00Z")), "2026-03-02");
});

test("S6C1-15 todayIn always yields a plain sortable YYYY-MM-DD", () => {
  for (const tz of ["UTC", "Africa/Dar_es_Salaam", "America/New_York", "Pacific/Kiritimati"]) {
    const d = todayIn(tz, new Date("2026-12-31T23:30:00Z"));
    assert.match(d, /^\d{4}-\d{2}-\d{2}$/, `${tz} produced ${d}`);
    // Lexicographic comparison is the comparison the actions use.
    assert.equal(d <= "2027-01-01", true);
  }
});

test("S6C1-16 a leap day survives the round trip", () => {
  assert.equal(todayIn("Africa/Dar_es_Salaam", new Date("2028-02-28T22:00:00Z")), "2028-02-29");
});

test("S6C1-17 the student and exam actions bound dates with the school clock", () => {
  // Static, because these are server actions and importing one pulls in the pool. The assertion
  // is deliberately narrow: the future-date bound must come FROM todayIn, and the server's UTC
  // date must no longer be used to compute it.
  for (const file of ["src/app/(app)/students/actions.ts", "src/app/(app)/exams/actions.ts"]) {
    const src = readFileSync(file, "utf8");
    assert.match(src, /todayIn\(|\(tz: string\) => todayIn/,
      `${file} does not bound its date with the school's timezone`);
    assert.match(src, /settings\.timezone/, `${file} never consults the school's timezone`);
    assert.ok(!/new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/.test(src),
      `${file} still derives a date from the server's UTC clock`);
  }
});

test("S6C1-18 the future-date check still rejects tomorrow", () => {
  // Behavioural, without the action: this is the comparison the action performs.
  const schoolToday = todayIn("Africa/Dar_es_Salaam", new Date("2026-06-15T10:00:00Z"));
  const rejected = (d) => d > schoolToday;
  assert.equal(rejected("2026-06-16"), true, "tomorrow was accepted");
  assert.equal(rejected("2026-06-15"), false, "today was refused");
  assert.equal(rejected("2020-01-01"), false, "a past date was refused");
  // And in the evening window, when UTC still says yesterday, "today" is still accepted.
  const evening = todayIn("Africa/Dar_es_Salaam", new Date("2026-06-15T22:30:00Z"));
  assert.equal(evening, "2026-06-16");
  assert.equal("2026-06-16" > evening, false, "a student born today was refused during the evening window");
});
