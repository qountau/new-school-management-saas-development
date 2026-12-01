// Unit tests for pure helpers. Run: node --test tests/unit/
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDate, formatMoney, formatPhone, monthKeys, normalizeTzPhone } from "../../src/lib/format.ts";
import { toCsv } from "../../src/lib/csv.ts";
import { slugify } from "../../src/lib/slug.ts";

test("Tanzanian phone numbers are normalised and validated", () => {
  assert.equal(normalizeTzPhone("0712 345 678"), "+255712345678");
  assert.equal(normalizeTzPhone("255712345678"), "+255712345678");
  assert.equal(normalizeTzPhone("+255 655-123-456"), "+255655123456");
  assert.equal(normalizeTzPhone("0512345678"), null);
  assert.equal(normalizeTzPhone("12345"), null);
  assert.equal(formatPhone("+255712345678"), "+255 712 345 678");
});

test("money is shown in TZS without inventing decimals", () => {
  assert.match(formatMoney("150000", "TZS", "en"), /TZS\s?150,000$/);
  assert.match(formatMoney("150000.30", "TZS", "en"), /150,000\.30$/);
  assert.match(formatMoney("0", "TZS", "sw"), /0$/);
});

test("dates follow the school's configured format in both languages", () => {
  assert.equal(formatDate("2026-03-05", "dd/MM/yyyy", "en"), "05/03/2026");
  assert.equal(formatDate("2026-03-05", "MM/dd/yyyy", "en"), "03/05/2026");
  assert.equal(formatDate("2026-03-05", "yyyy-MM-dd", "en"), "2026-03-05");
  assert.equal(formatDate("2026-03-05", "d MMM yyyy", "en"), "5 Mar 2026");
  assert.equal(formatDate("2026-05-05", "d MMM yyyy", "sw"), "5 Mei 2026");
  assert.equal(formatDate(null), "—");
});

test("month keys cover the requested window across year boundaries", () => {
  assert.deepEqual(monthKeys("2026-02-10", 4), ["2025-11", "2025-12", "2026-01", "2026-02"]);
});

test("CSV output escapes quotes and neutralises spreadsheet formulas", () => {
  const csv = toCsv(["a", "b"], [["x,y", '"q"'], ["=SUM(A1)", "-5"], ["+cmd", "@bad"]]);
  assert.match(csv, /"x,y","""q"""/);
  assert.match(csv, /'=SUM\(A1\),-5/);
  assert.match(csv, /'\+cmd,'@bad/);
});

test("school slugs are URL-safe", () => {
  assert.equal(slugify("St. Mary's Academy — Dar es Salaam"), "st-mary-s-academy-dar-es-salaam");
  assert.equal(slugify("  Élan School  "), "elan-school");
  assert.ok(slugify("x".repeat(100)).length <= 60);
});
