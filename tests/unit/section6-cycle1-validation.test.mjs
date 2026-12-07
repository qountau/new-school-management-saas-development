/**
 * Section 6, cycle 1 — findings S6-02 (impossible dates) and S6-03 (whitespace-only required text).
 *
 * Both were found by MEASURING the shared schemas rather than by reading them, and both share a
 * failure shape: the value passes validation, reaches the database, and is refused there with an
 * error the UI cannot attribute to a field.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { dateStr, optDate, text, money, uuid } = await import("../../src/lib/validation.ts");

const rejects = (schema, value) => schema.safeParse(value).success === false;

test("S6C1-6 an impossible calendar date is a field error, not a server error", () => {
  // These three previously passed validation and failed in PostgreSQL with SQLSTATE 22008, which
  // dbError() maps to "Something went wrong" — no field, no reason.
  for (const d of ["2026-02-30", "2026-13-01", "2026-04-31", "0000-01-01", "1899-12-31"]) {
    assert.ok(rejects(dateStr, d), `accepted as a date: ${d}`);
  }
});

test("S6C1-7 real dates are accepted, including leap days", () => {
  for (const d of ["2026-01-01", "2026-02-28", "2028-02-29", "2026-12-31", "2000-02-29"]) {
    assert.ok(dateStr.safeParse(d).success, `refused a real date: ${d}`);
  }
  // 2027 is not a leap year, so 29 February is not a date in it.
  assert.ok(rejects(dateStr, "2027-02-29"), "accepted 29 February in a non-leap year");
  assert.ok(rejects(dateStr, "1900-02-29"), "accepted 29 February 1900 (not a leap year)");
});

test("S6C1-8 the date stays a plain YYYY-MM-DD string, never a Date", () => {
  // Money and dates are strings end to end so no timezone can shift them.
  assert.equal(dateStr.parse("2026-03-01"), "2026-03-01");
  assert.equal(typeof dateStr.parse("2026-03-01"), "string");
});

test("S6C1-9 optional dates follow the same rules", () => {
  assert.equal(optDate.safeParse(undefined).success, true);
  assert.ok(rejects(optDate, "2026-02-30"));
  assert.equal(optDate.parse("2026-02-28"), "2026-02-28");
});

test("S6C1-10 required text cannot be satisfied with spaces", () => {
  assert.ok(text(1, 200).safeParse("").success === false, "accepted empty required text");
  assert.ok(text(1, 200).safeParse("   ").success === false, "accepted a whitespace-only name");
  assert.ok(text(1, 200).safeParse("\t\n").success === false, "accepted a tab/newline-only name");
  // A real name is untouched, including internal and surrounding characters an owner may use.
  assert.equal(text(1, 200).parse("Amina"), "Amina");
  assert.equal(text(1, 200).parse("  Amina  "), "  Amina  ", "the value must not be rewritten");
});

test("S6C1-11 the minimum counts trimmed characters, the maximum counts stored ones", () => {
  assert.ok(text(5, 20).safeParse(" abcd ").success === false, "a 4-character value padded to 6 passed");
  assert.ok(text(5, 20).safeParse(" abcde ").success, "a 5-character value was refused");
  // Unicode: an emoji is two UTF-16 units but one character to a reader.
  assert.ok(text(1, 3).safeParse("😀😀😀").success);
});

test("S6C1-12 money keeps refusing what the database would refuse", () => {
  for (const m of ["0", "0.00", "-1", "1e5", "1500.999", "1.234", "abc", ""]) {
    assert.ok(rejects(money, m), `accepted as money: ${m}`);
  }
  assert.equal(money.parse("1,500.50"), "1500.50");
});

test("S6C1-13 a malformed uuid is refused before it reaches SQL", () => {
  for (const u of ["", "abc", "00000000-0000-0000-0000-00000000000", " 00000000-0000-0000-0000-000000000000"]) {
    assert.ok(rejects(uuid, u), `accepted as uuid: ${u}`);
  }
  assert.ok(uuid.safeParse("00000000-0000-4000-8000-000000000000").success);
});
