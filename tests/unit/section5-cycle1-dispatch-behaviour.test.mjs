/**
 * Section 5, cycle 1 — behavioural proof for C15-01.
 *
 * This file imports the REAL route module and drives the REAL exported POST handler. Nothing
 * here is transcribed or pattern-matched from the source: the request object is the only stub,
 * and every network outcome is produced by a local HTTP server that records what arrived.
 *
 * The claims being measured are the ones that matter when this route is the only caller of an
 * irreversible purge:
 *
 *   - no credential and a wrong credential are refused, and nothing is dispatched;
 *   - an unknown job name reaches no target at all — the allowlist, not the caller, decides;
 *   - the target receives POST with the job's own query string, so its live branch is taken;
 *   - a job answering 401/500/503 is reported failed and the call answers 502: "the scheduler
 *     ran" must never be reported as "the purge happened";
 *   - an unreachable job fails loudly;
 *   - the cron secret is forwarded to the job (it re-authenticates) and never echoed back.
 *
 * Request shape: `nextUrl` is a real URL object, so `searchParams` and `origin` behave exactly
 * as they do in the runtime.
 */
import "../storage/register.mjs"; // lets the "server-only" guard resolve under plain Node
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

const { POST } = await import("../../src/app/api/cron/dispatch/route.ts");

const hits = [];
let reply = 200;
let server;

before(async () => {
  server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null });
    res.writeHead(reply, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: reply === 200 }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.CRON_SECRET = "s3cret-" + "x".repeat(32);
});

after(() => server.close());

const origin = () => `http://127.0.0.1:${server.address().port}`;

const dispatch = (query, auth, base = origin()) =>
  POST({
    method: "POST",
    headers: { get: (k) => (k.toLowerCase() === "authorization" ? auth : null) },
    nextUrl: new URL(`${base}/api/cron/dispatch${query}`),
  });

test("C15-8 no credential and a wrong credential dispatch nothing", async () => {
  hits.length = 0;
  const none = await dispatch("", null);
  const wrong = await dispatch("", "Bearer nope");
  assert.equal(none.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(hits, [], "an unauthenticated call reached a job");
});

test("C15-9 a missing CRON_SECRET refuses rather than dispatching open", async () => {
  delete process.env.CRON_SECRET;
  hits.length = 0;
  try {
    const res = await dispatch("", "Bearer anything");
    assert.equal(res.status, 503);
    assert.deepEqual(hits, [], "an unconfigured secret let a dispatch through");
  } finally {
    process.env.CRON_SECRET = "s3cret-" + "x".repeat(32);
  }
});

test("C15-10 an unknown job name reaches no target and names the allowlist", async () => {
  hits.length = 0;
  const res = await dispatch("?job=..%2F..%2Fapi%2Fcron%2Fretention", `Bearer ${process.env.CRON_SECRET}`);
  assert.equal(res.status, 400);
  assert.deepEqual(hits, [], "a request-chosen path reached the network");
  const body = await res.json();
  assert.deepEqual(body.allowed.sort(), ["r2-cleanup", "retention"]);
});

test("C15-11 the target receives POST with its live query string", async () => {
  hits.length = 0;
  reply = 200;
  const res = await dispatch("", `Bearer ${process.env.CRON_SECRET}`);
  assert.equal(res.status, 200);
  assert.deepEqual(
    hits.map((h) => `${h.method} ${h.url}`).sort(),
    ["POST /api/cron/r2-cleanup?dry_run=false", "POST /api/cron/retention?dry_run=false"],
    "a dispatched job did not arrive as a live POST",
  );
  assert.ok(hits.every((h) => h.auth === `Bearer ${process.env.CRON_SECRET}`), "the job was called without the secret");
});

test("C15-12 a selected job dispatches only that job", async () => {
  hits.length = 0;
  await dispatch("?job=retention", `Bearer ${process.env.CRON_SECRET}`);
  assert.deepEqual(hits.map((h) => h.url), ["/api/cron/retention?dry_run=false"]);
});

test("C15-13 a job that did not run is reported failed, not as success", async () => {
  for (const status of [401, 500, 503]) {
    hits.length = 0;
    reply = status;
    const res = await dispatch("?job=r2-cleanup", `Bearer ${process.env.CRON_SECRET}`);
    const body = await res.json();
    assert.equal(res.status, 502, `a ${status} from the job produced a successful dispatch`);
    assert.equal(body.success, false);
    assert.equal(body.results[0].status, "failed");
    assert.equal(body.results[0].http_status, status);
  }
  reply = 200;
});

test("C15-14 the cron secret never appears in the response body", async () => {
  const res = await dispatch("", `Bearer ${process.env.CRON_SECRET}`);
  const text = await res.text();
  assert.ok(!text.includes("s3cret-" + "x".repeat(32)), "the secret was echoed back to the caller");
});

test("C15-15 an unreachable job is a failure, not a silent pass", async () => {
  const dead = createServer();
  await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const deadBase = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((r) => dead.close(r));
  const res = await dispatch("", `Bearer ${process.env.CRON_SECRET}`, deadBase);
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.ok(body.results.every((r) => r.status === "failed"), "an unreachable job reported ok");
});
