/**
 * Section 5, cycle 1 — finding C15-02 (Medium): the R2 client had no request timeout at all.
 *
 * MEASURED before the fix, against a TCP server that accepts the connection and never answers
 * (the shape of a Cloudflare edge stall, not a DNS failure — DNS fails fast and loudly):
 *
 *   node --import tsx → deleteObject(client, cfg, "uploads/x") on the shipped `makeClient`
 *   → still pending after 120 s, killed by the harness. Not resolved, not rejected: hung.
 *
 * `src/lib/storage/presign.ts` built its `S3Client` from region/endpoint/credentials/checksums
 * only. The AWS SDK's Node HTTP handler defaults both `connectionTimeout` and `requestTimeout`
 * to 0, i.e. "wait forever" — so a stalled R2 socket is bounded by nothing but the platform
 * killing the function (60 s for the cleanup cron, and less for a request-path upload).
 *
 * A second trap sat inside the obvious fix. Setting `requestTimeout` alone does NOT fail the
 * request: `@smithy/node-http-handler` 4.14.2 logs
 *   "@smithy/node-http-handler - [WARN] a request has exceeded the configured N ms requestTimeout"
 * and keeps waiting. MEASURED: with requestTimeout: 3000 alone, the call was still pending at
 * 30 s (harness timeout). `throwOnRequestTimeout: true` is what turns it into
 *   TimeoutError / code ETIMEDOUT, MEASURED after 3005 ms.
 *
 * And the timeout is multiplied by the SDK's retries. MEASURED with requestTimeout 15 s at the
 * default 3 attempts, one stalled delete took 45.1 s to reject — three quarters of the cleanup
 * cron's 60 s maxDuration spent on a single object. The budget is therefore pinned as a product,
 * and MEASURED again after the fix: 24.1 s worst case.
 *
 * So this suite asserts both halves, and the behavioural test fails if either is missing.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync("src/lib/storage/presign.ts", "utf8");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

test("C15-16 the R2 client bounds connection and request time", () => {
  assert.match(src, /requestHandler/, "no request handler is configured: the SDK waits forever");
  assert.match(src, /connectionTimeout:\s*CONNECTION_TIMEOUT_MS/);
  assert.match(src, /requestTimeout:\s*REQUEST_TIMEOUT_MS/);
  // The attempt count is part of the budget: the SDK retries a timeout, so N attempts multiply
  // the ceiling. MEASURED at requestTimeout 15s and 3 attempts: one stalled delete took 45.1s.
  assert.match(src, /maxAttempts:\s*MAX_ATTEMPTS/);
  const request = Number(src.match(/REQUEST_TIMEOUT_MS\s*=\s*([\d_]+)/)[1].replace(/_/g, ""));
  const attempts = Number(src.match(/MAX_ATTEMPTS\s*=\s*(\d+)/)[1]);
  assert.ok(request * attempts <= 30_000,
    `a stalled object can cost ${request * attempts} ms, which is over half the 60s cleanup budget`);
});

test("C15-17 the request timeout is an error, not a warning", () => {
  assert.match(src, /throwOnRequestTimeout:\s*true/,
    "without throwOnRequestTimeout the SDK only logs a warning and keeps waiting");
});

test("C15-18 the handler is a direct, pinned dependency, not a transitive accident", () => {
  // `import "@smithy/node-http-handler"` resolving out of node_modules by hoisting would
  // break on any lockfile reshuffle, and the timeout would silently stop existing.
  assert.ok(
    pkg.dependencies?.["@smithy/node-http-handler"],
    "@smithy/node-http-handler must be declared: the timeout depends on it",
  );
});

test("C15-19 a stalled R2 endpoint fails fast instead of hanging the worker", async () => {
  // Measured behaviour, not source shape. A server that accepts and never replies is the
  // failure mode that actually hangs an upload or a cleanup run.
  const { makeClient, deleteObject } = await import("../../src/lib/storage/presign.ts");

  const stall = createServer(() => {});
  await new Promise((r) => stall.listen(0, "127.0.0.1", r));
  const port = stall.address().port;

  const cfg = {
    endpoint: `http://127.0.0.1:${port}`,
    bucket: "b",
    accessKeyId: "k",
    secretAccessKey: "s",
    region: "auto",
  };

  const started = Date.now();
  const outcome = await Promise.race([
    deleteObject(makeClient(cfg), cfg, "uploads/stalled").then(
      () => ({ kind: "resolved" }),
      (e) => ({ kind: "threw", name: e?.name, code: e?.code }),
    ),
    new Promise((r) => setTimeout(() => r({ kind: "hung" }), 40_000)),
  ]);
  const elapsed = Date.now() - started;
  stall.close();

  assert.notEqual(outcome.kind, "hung", `the R2 call was still pending after ${elapsed} ms`);
  assert.equal(outcome.kind, "threw", "a stalled endpoint must not look like a successful delete");
  // The whole budget, not one attempt: 3 attempts x 8 s plus backoff. The point of the ceiling
  // is that the call ENDS well inside the 60 s cleanup maxDuration and the 60 s function cap.
  assert.ok(elapsed < 40_000, `took ${elapsed} ms — the bound is not being applied`);
  assert.ok(outcome.name === "TimeoutError", `a stalled store surfaced as ${outcome.name}`);
});
