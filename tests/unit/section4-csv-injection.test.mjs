/**
 * Section 4 — CSV export (mandatory check D, regression scenario 7).
 *
 * Excel/Sheets treat a cell whose first character is = + - @ (or a tab/CR) as a formula.
 * Because the same export carries student names, guardian notes and amounts, the payload is
 * whatever a parent or clerk can type into a free-text field, opened later by an accountant.
 *
 * MEASURED: the existing rule neutralised = + - @ tab and CR, and left plain numbers alone.
 * One gap found: a leading ZERO-WIDTH character (U+200B) put the "=" past the prefix check
 * while Excel still ignores the invisible character and evaluates the formula.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { toCsv } = await import("../../src/lib/csv.ts");

/** Minimal RFC 4180 reader, so the assertions are about what a spreadsheet parses. */
function parseRows(csv) {
  const text = csv.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      // A quoted field may legally contain CRLF; only an unquoted CRLF ends the row.
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i += 1; }
    else cell += ch;
  }
  return rows;
}

const one = (value) => parseRows(toCsv(["x"], [[value]]))[1][0];

test("S4-03 § every formula-leading character is neutralised", () => {
  const dangerous = [
    "=1+1",
    "=cmd|' /c calc'!A0",
    "+255700000000",
    "@SUM(A1)",
    "\tTAB",
    "\rCR",
    "=HYPERLINK(\"http://evil\",\"click\")",
  ];
  for (const value of dangerous) {
    const cell = one(value);
    assert.ok(
      cell.startsWith("'"),
      `a cell starting with ${JSON.stringify(value[0])} was not neutralised: ${JSON.stringify(cell)}`,
    );
    // The original text must survive after the quote, so the data is still readable.
    assert.equal(cell.slice(1), value, "neutralising the cell altered the value");
  }
});

test("S4-03 § legitimate numbers stay numbers, so finance exports are still usable", () => {
  // A leading "-" on a real number must NOT be quoted, or every negative amount in a
  // finance export becomes text and sum() silently returns 0.
  for (const value of ["-5", "-12.50", "-0.01", "-1234567.89"]) {
    assert.equal(one(value), value, `${value} was turned into text`);
  }
  assert.equal(one("1234.56"), "1234.56");
});

test("S4-03 § invisible leading characters cannot smuggle a formula past the check", () => {
  // Excel ignores these when deciding whether a cell is a formula.
  const invisible = ["\u200B=1+1", "\u200C=1+1", "\u200D=1+1", "\u2060=1+1", "\uFEFF=1+1", "\u00A0=1+1", " \u200B=1+1"];
  for (const value of invisible) {
    const cell = one(value);
    assert.ok(
      cell.startsWith("'"),
      `an invisible character smuggled a formula past the check: ${JSON.stringify(cell)}`,
    );
  }
});

test("S4-03 § quoting, commas, newlines and unicode survive a round trip", () => {
  const values = ['O\'Brien, "Jr"', "line1\nline2", "Juma\u2019s", "", "  padded  ", "Kiswahili: shule"];
  const parsed = parseRows(toCsv(["a", "b", "c", "d", "e", "f"], [values]))[1];
  assert.deepEqual(parsed, values, "the round trip changed the values");
});

test("S4-03 § headers and rows cannot disagree in width", () => {
  const rows = parseRows(toCsv(["a", "b", "c"], [["1", "2", "3"], ["4", "5", "6"]]));
  assert.equal(rows.length, 3);
  for (const r of rows) assert.equal(r.length, 3, "a row has a different width from the header");
});
