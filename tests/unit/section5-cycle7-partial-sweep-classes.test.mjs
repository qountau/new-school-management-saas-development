/**
 * Section 5, cycle 7 — finding S5-16 (Medium): the partial-failure blindness fixed for late fees in
 * cycle 6 is present in two more sweeps, and one of them was already recording the failure.
 *
 * MEASURED against the source, for each sweep that returns a `failed` count:
 *
 *   RPC                                  returns 'failed'   route inspects it
 *   -----------------------------------  -----------------  -----------------
 *   run_late_fees_all()                  yes                yes   (S5-15, cycle 6)
 *   run_reminder_generation()            yes                NO
 *   run_auto_invoicing()                 yes                NO
 *
 * `src/app/api/cron/reminders/route.ts` and `src/app/api/cron/invoices/route.ts` both return
 * `r.rows[0]?.r` with HTTP 200 and never look at the field. So a reminder sweep that failed for
 * several schools, and an invoicing sweep that failed to bill several schools, both look like
 * clean runs to the scheduler and to the heartbeat.
 *
 * The invoicing case is the sharper one: `run_auto_invoicing_tracked()` already writes
 * `status = 'failed'` into `auto_invoice_runs` when `failed > 0`
 * (db/migrations/20261130000003_phase3_reminders.sql:344). The database says the run failed and
 * the heartbeat therefore reports a stale/failed job, while the ROUTE that triggered it answered
 * 200. Two observers of the same run disagree, and the one the scheduler sees is the optimistic
 * one — the same "the signal exists but is disconnected" shape as S5-11.
 *
 * This is one finding, not three: it is one omission repeated at three call sites, and fixing it
 * per-site is what let the third one drift in the first place. The fix is a shared helper that
 * turns a sweep's own tally into a status, used by every sweep route.
 */
import "../storage/register.mjs"; // lets the "server-only" guard resolve under plain Node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const code = (path) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

const tryBody = (path) => {
  const src = code(path);
  return src.slice(src.indexOf("try {"), src.indexOf("} catch"));
};

const SWEEPS = {
  "late-fees": "src/app/api/cron/late-fees/route.ts",
  reminders: "src/app/api/cron/reminders/route.ts",
  invoices: "src/app/api/cron/invoices/route.ts",
};

test("S5C7-1 every sweep route uses the shared partial-failure decision", () => {
  for (const [job, path] of Object.entries(SWEEPS)) {
    assert.match(code(path), /sweepOutcome\(/,
      `${job} decides its own status instead of using the shared helper`);
  }
});

test("S5C7-2 no sweep answers a plain 200 when its tally reports failures", () => {
  for (const [job, path] of Object.entries(SWEEPS)) {
    const body = tryBody(path);
    assert.ok(body.length > 50, `could not isolate ${job}'s try body`);
    // The status must COME FROM the helper. Asserting only "not a hardcoded 200 in one shape"
    // was too weak: a route could still return `{ status: 200 }` and pass.
    assert.match(body, /status:\s*outcome\.status/,
      `${job} does not take its status from sweepOutcome()`);
    assert.ok(!/status:\s*200\b/.test(body),
      `${job} hardcodes a success status`);
  }
});

test("S5C7-3 the helper treats a partial sweep as a distinct outcome, not a total failure", () => {
  const helper = code("src/lib/ops/sweep-outcome.ts");
  assert.match(helper, /failed/, "the helper does not read the failed count");
  assert.match(helper, /207/, "a partial sweep is not distinguishable from a clean one");
  assert.match(helper, /500|502/, "a total failure is not distinguishable from a partial one");
});

test("S5C7-4 the helper cannot be given an unbounded or absent tally", () => {
  const helper = code("src/lib/ops/sweep-outcome.ts");
  // A missing/NaN count must read as a failure, never as success: the honest reading of "I cannot
  // tell how many failed" is not "none failed".
  assert.match(helper, /Number\.isFinite|typeof[\s\S]{0,40}number/,
    "a non-numeric failed count would be treated as zero");
});

// Behavioural: the helper's boundary, which is where an optimistic guess would live.
const { sweepOutcome, sweepRecordedAsFailed } = await import("../../src/lib/ops/sweep-outcome.ts");

test("S5C7-5 a clean tally is a 200 and is not recorded as failed", () => {
  const o = sweepOutcome({ schools: 4, failed: 0 });
  assert.equal(o.status, 200);
  assert.equal(o.partial, false);
  assert.equal(sweepRecordedAsFailed(o), false);
});

test("S5C7-6 a partial tally is a 207, and IS recorded as failed", () => {
  const o = sweepOutcome({ schools: 4, failed: 2 });
  assert.equal(o.status, 207);
  assert.equal(o.partial, true);
  assert.equal(o.failed, 2);
  assert.equal(sweepRecordedAsFailed(o), true);
});

test("S5C7-7 an unusable tally fails closed", () => {
  // "I cannot tell how many failed" must never read as "none failed".
  for (const tally of [null, undefined, {}, { failed: "2" }, { failed: null }, { failed: Number.NaN }]) {
    const o = sweepOutcome(tally);
    assert.equal(o.status, 500, `tally ${JSON.stringify(tally)} was read as success`);
    assert.equal(sweepRecordedAsFailed(o), true);
  }
});

test("S5C7-8 a negative or fractional count cannot manufacture success", () => {
  assert.equal(sweepOutcome({ failed: -1 }).status, 200, "a negative count is not a failure");
  assert.equal(sweepOutcome({ failed: 0.5 }).status, 207, "a fractional count must still be a partial");
});
