import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const migration = readFileSync("db/migrations/20261203000014_academic_concurrency_and_timetable_intervals.sql", "utf8");
const academics = readFileSync("src/app/(app)/academics/actions.ts", "utf8");
const attendanceAction = readFileSync("src/app/(app)/attendance/actions.ts", "utf8");
const attendanceDal = readFileSync("src/dal/attendance.ts", "utf8");
const exams = readFileSync("src/app/(app)/exams/actions.ts", "utf8");

test("academic migration enforces current-term and timetable relationships", () => {
  assert.match(migration, /current term must belong to current academic year/);
  assert.match(migration, /new\.starts_on < year_row\.starts_on/);
  assert.match(migration, /subject is not attached to class/);
  assert.match(migration, /new\.starts_at < s\.ends_at and new\.ends_at > s\.starts_at/);
  assert.match(migration, /teacher already has an overlapping slot/);
  assert.match(migration, /room already has an overlapping slot/);
  assert.match(migration, /for update/);
  assert.match(migration, /pg_advisory_xact_lock/);
});

test("academic actions validate the target before clearing current state", () => {
  assert.match(academics, /Academic year not found/);
  assert.match(academics, /Term is not in the current academic year/);
  assert.match(academics, /setCurrentTermAction/);
});

test("attendance notes follow the visible register into durable inserts", () => {
  assert.match(attendanceAction, /note_/);
  assert.match(attendanceAction, /saveAttendance\([^;]+notes\)/s);
  assert.match(attendanceDal, /attendance_records \(school_id, session_id, student_id, status, note\)/);
});

test("marks register is one restricted transaction instead of partial per-row commits", () => {
  const body = exams.slice(exams.indexOf("export async function saveMarksAction"), exams.indexOf("const statusSchema"));
  assert.equal((body.match(/withUser\(/g) ?? []).length, 1);
  assert.match(body, /for \(const mark of marksToSave\)/);
  assert.match(body, /roll back every mark/);
});
