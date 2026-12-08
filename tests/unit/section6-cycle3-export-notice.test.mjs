/**
 * Section 6, cycle 3 — the second half of finding S6-06: an export that is truncated must say so.
 *
 * Handing a finance officer the first 50,000 rows of 60,000 and calling it a CSV is worse than
 * failing: the file opens, the totals compute, and the number is wrong by ten thousand invoices.
 * The route now advertises truncation in a response header and advertises the row count when it is
 * complete, so a caller can distinguish "this is all of it" from "this is the first part".
 *
 * Static assertions, because the route requires a live session and a pool: what is checked is that
 * the decision exists and comes from comparing the returned length against the cap the SQL used.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const route = readFileSync("src/app/api/export/[kind]/route.ts", "utf8");
const reports = readFileSync("src/dal/reports.ts", "utf8");
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");

test("S6C3-5 truncation is detected against the same cap the query used", () => {
  assert.match(route, /import \{[^}]*EXPORT_ROW_CAP[^}]*\} from "@\/dal\/reports"/,
    "the route does not import the cap, so its comparison would drift from the SQL");
  assert.match(route, /data\.length\s*>=\s*EXPORT_ROW_CAP/,
    "the route never compares the result length against the cap");
});

test("S6C3-6 a truncated response is distinguishable from a complete one", () => {
  const body = stripComments(route);
  assert.match(body, /X-Export-Truncated/, "a truncated export is not flagged in the response");
  assert.match(body, /X-Export-Rows/, "a complete export does not report its row count");
  // The flag must not appear on the complete branch as a constant — it must be conditional.
  assert.match(body, /if \(truncated\) \{[\s\S]{0,200}X-Export-Truncated/,
    "the truncation header is not set conditionally");
});

test("S6C3-7 the cap is defined once, in the DAL, not restated in the route", () => {
  const literals = [...stripComments(route).matchAll(/\b(50_?000)\b/g)];
  assert.deepEqual(literals.map((m) => m[1]), [],
    "the route restates the row cap as a literal instead of importing EXPORT_ROW_CAP");
  assert.match(reports, /export const EXPORT_ROW_CAP = 50_000;/);
});
