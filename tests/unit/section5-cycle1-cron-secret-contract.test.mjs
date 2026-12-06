/**
 * Section 5, cycle 1 — finding C15-05 (Low–Medium): the schedule's own credential was optional.
 *
 * Every cron route fails closed without `CRON_SECRET` (503, and correct — an unset secret must
 * never mean "no auth"), and `/api/health` reports `runtime_configuration` by checking
 * DATABASE_URL, AUTH_DATABASE_URL, BETTER_AUTH_SECRET, UPLOAD_INTENT_SECRET and APP_URL.
 * `CRON_SECRET` was on neither list. MEASURED: it is present in `.env.example` only as an empty
 * assignment with no indication that anything depends on it, and it is absent from the health
 * check's required set.
 *
 * The result is a deployment that can report itself healthy while every scheduled job answers
 * 503 and does nothing. `dispatch` makes this worse rather than better: it forwards the secret
 * to the jobs it calls, so with CRON_SECRET unset it answers 503 itself and the schedule stops —
 * which is safe, but silent, and it is precisely the C15-04 failure mode.
 *
 * Two corrections:
 *   1. the documented contract says CRON_SECRET is required for scheduling to work at all;
 *   2. `/api/health` reports it, so a deployment missing it is visibly degraded rather than
 *      green.
 *
 * The health entry is a WARNING, not an error: a deployment that does not schedule anything (a
 * preview, a local build) is not unhealthy, and making it fatal would take the application down
 * over a background job. What it must not be is invisible.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const example = readFileSync(".env.example", "utf8");
const health = readFileSync("src/app/api/health/route.ts", "utf8");

test("C15-36 the environment contract says CRON_SECRET is required for scheduling", () => {
  const line = example.split("\n").findIndex((l) => /^CRON_SECRET=/.test(l));
  assert.ok(line > -1, "CRON_SECRET is not in .env.example");
  // The two lines above the assignment (the comment block) must say it is required.
  const context = example.split("\n").slice(Math.max(0, line - 4), line + 1).join("\n");
  assert.match(context, /required|mandatory|must/i,
    "an empty CRON_SECRET= with no warning is how a deployment ends up without it");
});

test("C15-37 health reports a missing CRON_SECRET instead of staying green", () => {
  assert.match(health, /CRON_SECRET/,
    "a deployment with no cron secret reports itself healthy while every job is a 503");
});

test("C15-38 a missing cron secret is a degraded warning, not an outage", () => {
  // It must be reported, and it must not be added to the `requiredFailed` set: a preview
  // deployment that schedules nothing is not unhealthy.
  const required = health.slice(health.indexOf("requiredFailed"), health.indexOf("requiredFailed") + 400);
  assert.ok(!/checks\.cron/.test(required), "the cron secret became a hard outage condition");
  assert.match(health, /cron_configuration|checks\.cron/);
});
