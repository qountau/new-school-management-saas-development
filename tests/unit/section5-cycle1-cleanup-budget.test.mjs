/**
 * Section 5, cycle 1 - finding S5-C1-02 (High): a slow storage provider made the cleanup
 * worker die without finalising its run.
 *
 * MEASURED against a bucket that accepts the TCP connection and never answers: one
 * `remove()` costs ~24 s (the S3 client's 8 s request timeout, three attempts, confirmed
 * directly). A live sweep claims 20 queued deletions and calls `remove()` once each,
 * serially, so a single run needs ~480 s. The route's maxDuration is 60 s, so the platform
 * killed the process mid-sweep:
 *
 *   storage_cleanup_runs.id = 19  status = 'running'   (still there minutes later)
 *   worker_leases('r2-cleanup')   held for its full 120 s
 *   the next run: "cleanup-already-running" - correct, but nothing ever finished 19
 *
 * No data was lost (deletion_attempts caps at 10 and rows go back to failed), but the job
 * died silently and the health check treats `running` as in-progress, so a permanently broken
 * worker looked healthy.
 *
 * The fix is a time budget, below the route's maxDuration, after which the sweep stops
 * claiming new deletions and writes its own final status. These tests drive the real runner
 * with a fake clock, so they measure the loop rather than the source text.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { executeCleanup, DEFAULT_TIME_BUDGET_MS } = await import("../../src/lib/storage/cleanup-runner.ts");

/** A dependency set whose remove() burns costMs of fake time per call and records everything. */
function harness({ queued, costMs, lease = "tok" }) {
  let clock = 0;
  const log = [];
  const deletions = Array.from({ length: queued }, (_, i) => ({ id: `f${i}`, school_id: "s", storage_path: `uploads/${i}` }));
  const deps = {
    acquireLease: async () => (log.push("lease"), lease),
    releaseLease: async () => { log.push("release"); },
    startRun: async () => (log.push("startRun"), 99),
    finishRun: async (_id, _c, status) => { log.push(`finishRun:${status}`); },
    peekDeletions: async () => deletions,
    claimDeletions: async () => deletions,
    finishDeletion: async (id, ok) => { log.push(`finish:${id}:${ok}`); },
    getCursor: async () => null,
    advanceCursor: async () => { log.push("cursor"); },
    listPage: async () => ({ objects: [] }),
    referencedPaths: async () => [],
    remove: async () => { clock += costMs; },
  };
  return { deps, log, now: () => clock };
}

test("S5C1-02 the budget is below the route's 60 s maxDuration", () => {
  const route = readFileSync("src/app/api/cron/r2-cleanup/route.ts", "utf8");
  const routeCap = Number(route.match(/maxDuration\s*=\s*(\d+)/)?.[1]);
  assert.ok(routeCap >= 60, `route maxDuration is ${routeCap}`);
  assert.ok(DEFAULT_TIME_BUDGET_MS < routeCap * 1000,
    `the sweep may use ${DEFAULT_TIME_BUDGET_MS} ms inside a ${routeCap} s route: it can be killed before it writes its status`);
});

test("S5C1-02 a provider costing 24 s per call no longer runs into the platform limit", async () => {
  const h = harness({ queued: 20, costMs: 24_000 });
  const r = await executeCleanup(h.deps, false, 24, { now: h.now });
  const removals = h.log.filter((l) => l.startsWith("finish:")).length;
  assert.ok(removals <= 2, `${removals} deletions were attempted; the budget did not stop the loop`);
  assert.equal(r.outOfTime, true, "the run must report that it stopped early");
  assert.ok(h.log.includes("finishRun:partial"), `final status was ${h.log.find((l) => l.startsWith("finishRun"))}`);
  assert.ok(!h.log.includes("finishRun:completed"), "a sweep that ran out of time must not claim it completed");
  assert.ok(h.log.includes("release"), "the lease was not released: the next run would be blocked");
  assert.ok(removals < 20, "some work must be left for the next run");
});

test("S5C1-02 a fast provider still drains the whole queue and reports completed", async () => {
  const h = harness({ queued: 20, costMs: 50 });
  const r = await executeCleanup(h.deps, false, 24, { now: h.now });
  assert.equal(h.log.filter((l) => l.startsWith("finish:")).length, 20);
  assert.equal(r.outOfTime, false);
  assert.ok(h.log.includes("finishRun:completed"), "a sweep that finished must still say so");
});

test("S5C1-02 an empty queue is not affected", async () => {
  const h = harness({ queued: 0, costMs: 24_000 });
  const r = await executeCleanup(h.deps, false, 24, { now: h.now });
  assert.equal(r.outOfTime, false);
  assert.ok(h.log.includes("finishRun:completed"));
});

test("S5C1-02 when another worker holds the lease nothing is claimed", async () => {
  const h = harness({ queued: 5, costMs: 0, lease: null });
  const r = await executeCleanup(h.deps, false, 24, { now: h.now });
  assert.equal(r.skipped, true);
  assert.ok(!h.log.includes("startRun"), "a skipped run must not open a run row");
  assert.ok(!h.log.some((l) => l.startsWith("finish:")), "a skipped run must not touch deletions");
});

test("S5C1-02 the LISTING gets the same treatment: it can cost 24 s too", async () => {
  // MEASURED: with the budget applied only to the deletion loop, a sweep of 3 queued files still
  // took 72 s end to end, because the listing ran after the budget was spent. The platform would
  // have killed it. Verified live: run 21 now ends "failed" with completed_at set instead of
  // hanging at "running".
  let clock = 0;
  const log = [];
  const deletions = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, school_id: "s", storage_path: `uploads/${i}` }));
  const deps = {
    acquireLease: async () => "tok", releaseLease: async () => { log.push("release"); },
    startRun: async () => (log.push("startRun"), 1),
    finishRun: async (_i, _c, st) => { log.push(`finishRun:${st}`); },
    peekDeletions: async () => deletions, claimDeletions: async () => deletions,
    finishDeletion: async () => { log.push("finish"); },
    getCursor: async () => null,
    advanceCursor: async () => { log.push("cursor"); },
    listPage: async () => { log.push("list"); clock += 24_000; return { objects: [] }; },
    referencedPaths: async () => [],
    remove: async () => { clock += 24_000; },
  };
  const r = await executeCleanup(deps, false, 24, { now: () => clock });
  assert.equal(r.outOfTime, true);
  assert.ok(!log.includes("list"), "the listing was started after the budget was gone");
  assert.ok(log.includes("finishRun:partial"), `status was ${log.find((l) => l.startsWith("finishRun"))}`);
  assert.ok(log.includes("release"), "the lease must still be released");
  // and the worst case fits inside the route's 60 s
  assert.ok(clock + 24_000 < 60_000, `worst case ${clock + 24_000} ms exceeds the route limit`);
});

test("S5C1-02 the route reports the early stop instead of swallowing it", () => {
  const route = readFileSync("src/app/api/cron/r2-cleanup/route.ts", "utf8");
  assert.match(route, /out_of_time\s*:\s*result\.outOfTime/,
    "the response does not tell the operator the sweep stopped early");
});
