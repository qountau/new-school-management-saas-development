/**
 * Section 5, cycle 6 — finding S5-15 (Medium): a sweep that fails for some schools still reports
 * success, so the failures are invisible to the scheduler.
 *
 * MEASURED against the source:
 *   db/migrations/20261203000057_late_fee_sweep_containment.sql
 *     `exception when others then v_failed := v_failed + 1; raise warning ...`
 *     returns `jsonb_build_object('schools' …, 'penalties_applied' …, 'failed', v_failed, 'on', …)`
 *   src/app/api/cron/late-fees/route.ts
 *     `return NextResponse.json(r.rows[0]?.r ?? {});`   — HTTP 200, whatever `failed` says.
 *
 * Two separate problems, and the second is the one that makes the first worse:
 *
 *  1. A partial failure is a 200. The scheduler — Vercel's cron, or the workflow that checks
 *     `if (r.errors > 0) process.exit(1)` — sees success. Cycle 1 measured that a dependency
 *     outage correctly answers 502 (scenario 4: "never falsely reports success"); this path
 *     reintroduces exactly that false success at a finer grain.
 *
 *  2. `raise warning` goes to the PostgreSQL client's notice channel, and `pg` does not re-emit
 *     notices as application logs. So the per-school reason is not in the application log at all.
 *     An operator reading the platform log sees a 200 and nothing else.
 *
 * The containment itself is right and must stay: S2-022/S2-021 established that one school's
 * constraint violation must not stop every later school from being charged. The fix is to make the
 * contained failures REPORTABLE, not to remove the containment.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const route = readFileSync("src/app/api/cron/late-fees/route.ts", "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

// Isolate the try body: the catch block legitimately contains the word "failed", so scanning the
// whole file lets a status assertion pass on text from the error path.
const tryBody = route.slice(route.indexOf("try {"), route.indexOf("} catch"));

test("S5C6-5 a sweep with failed schools does not answer 200", () => {
  assert.ok(tryBody.length > 50, "could not isolate the try body; this scan is broken");
  // The success path must read the RPC's own failure count...
  assert.match(tryBody, /\.failed|\bfailed\b/,
    "the route never inspects the failed count its RPC returns");
  // ...and the status must depend on it. Cycle 7 moved the decision into a shared helper
  // (S5-16) because two other sweeps had the same omission; the property is unchanged.
  assert.match(tryBody, /status:\s*outcome\.status/,
    "a partial sweep still returns a plain success status");
});

test("S5C6-6 a total failure is still a failure", () => {
  const catchBlock = route.slice(route.indexOf("} catch"));
  assert.match(catchBlock, /status:\s*500/, "the total-failure path no longer answers 500");
});

test("S5C6-7 the failure count reaches the liveness record", () => {
  // Otherwise the heartbeat says the job ran, and the run log says nothing about it half-working.
  const call = route.slice(route.indexOf('recordJobRun('), route.indexOf("const tally"));
  assert.ok(call.length > 50, "could not isolate the recordJobRun call; this scan is broken");
  // The call must pass an outcome function that turns `failed > 0` into a failed run.
  assert.match(call, /failed/,
    "the job run records success even when schools failed");
  assert.match(call, /\?\s*"failed"\s*:\s*"ok"/,
    "the run outcome is not derived from the failure count");
});

test("S5C6-8 the containment that protects later schools is untouched", () => {
  const sql = readFileSync("db/migrations/20261203000057_late_fee_sweep_containment.sql", "utf8");
  assert.match(sql, /exception when others then/,
    "removing the per-school containment would reintroduce S2-022's cross-tenant blast radius");
  assert.match(sql, /v_failed := v_failed \+ 1/);
});

