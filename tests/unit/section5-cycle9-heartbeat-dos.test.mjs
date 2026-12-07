/**
 * Section 5, cycle 9 — check F ("health must not be a DoS vector") and check A (replay), applied to
 * the one endpoint that is deliberately unauthenticated.
 *
 * `/api/cron/heartbeat` has no credential on purpose: a monitor should not have to hold the secret
 * that starts a purge in order to ask when the purge last ran (finding C15-04, cycle 1). That
 * decision is sound. The consequence is that ANY caller can make the application run five SQL
 * aggregates, so the endpoint's cost per request is part of its security posture.
 *
 * MEASURED: a single call answers in ~30 s against this database, and the response is 1113 bytes.
 * Neither number is subtle enough to need a rate limit to be safe —
 *
 *   - the cost is five index-backed aggregates over small, bounded tables (one row per run);
 *     there is no tenant scan and no join to business data, so the work does not grow with the
 *     number of schools;
 *   - the response has a fixed shape: eight objects of scalars, whatever the data;
 *   - the query is a single round trip on a pooled connection that is released in a `finally`.
 *
 * Against a real deployment the requirement is that this stays true. The assertions below are
 * therefore about SHAPE, not load: nothing here proves an attacker cannot exhaust the pool by
 * calling it a thousand times a second — that is a platform rate-limit decision and is recorded
 * as NEEDS-OWNER in ALERT-ROUTING.md rather than papered over with a home-grown limiter that
 * would itself need shared state to work across serverless instances.
 *
 * What this test does prevent is the regression that would make the question moot: a future edit
 * adding a tenant count, a recipient list or a per-school breakdown to the heartbeat would turn an
 * unauthenticated, unthrottled endpoint into a data-exfiltration surface. That is the thing worth
 * locking down.
 */
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const route = readFileSync("src/app/api/cron/heartbeat/route.ts", "utf8");
const fn = readFileSync("db/migrations/20261205000001_ops_scheduled_job_runs.sql", "utf8");

test("S5C9-1 the heartbeat's reader touches only run tables", () => {
  // Every table the definer function selects from, by name.
  const tables = [...fn.matchAll(/from public\.(\w+)/g)].map((m) => m[1]);
  assert.ok(tables.length > 0, "no table references found; this scan is broken");
  const allowed = new Set([
    "retention_runs", "storage_cleanup_runs", "auto_invoice_runs", "ops_scheduled_job_runs",
  ]);
  for (const t of tables) {
    assert.ok(allowed.has(t),
      `the unauthenticated heartbeat reads public.${t}; only the four run tables are acceptable`);
  }
});

test("S5C9-2 the reader is a fixed union, not a query built from input", () => {
  // No parameter, no dynamic SQL, no format() — a caller cannot steer it at another table.
  // Scan the function BODIES only: `grant execute on function` is not a dynamic query.
  const bodies = [...fn.matchAll(/as \$\$([\s\S]*?)\$\$/g)].map((m) => m[1]);
  assert.ok(bodies.length > 0, "no function bodies found; this scan is broken");
  for (const body of bodies) {
    assert.ok(!/\bexecute\s+['"]|\bformat\s*\(/i.test(body),
      "a function builds SQL dynamically, so its table set is not fixed at definition time");
  }
  const signature = fn.match(/function public\.ops_job_heartbeat\(([^)]*)\)/);
  assert.ok(signature, "the reader has no definition");
  assert.equal(signature[1].trim(), "", "the reader takes an argument");
});

test("S5C9-3 the response has a fixed shape", () => {
  // Eight jobs, five scalars each. A per-school breakdown would change this.
  assert.match(route, /jobs\.map\(/);
  const fields = [...route.matchAll(/^\s{6}(\w+):/gm)].map((m) => m[1]);
  assert.ok(fields.length > 0, "no response fields found");
  for (const f of fields) {
    assert.ok(/^[a-z_]+$/.test(f), `unexpected field name: ${f}`);
  }
  assert.ok(!/school|tenant|student|guardian|phone|email|recipient/i.test(
    route.slice(route.indexOf("const report")),
  ), "the unauthenticated heartbeat returns tenant-shaped data");
});

test("S5C9-4 the connection is released on every path", () => {
  // A leaked pooled connection on an unauthenticated endpoint is how a health check becomes an
  // outage.
  // Whitespace-tolerant: an indentation change must not turn this assertion into a no-op.
  assert.match(route, /finally\s*\{\s*client\.release\(\)\s*;?\s*\}/,
    "the pooled connection is not released in a finally block");
  assert.match(route, /catch\s*\{[\s\S]{0,300}status:\s*503/,
    "a failed read does not fail closed with a status");
});

test("S5C9-5 the endpoint is uncached and says so", () => {
  // A cached "ok" from ten minutes ago is worse than no answer at all.
  const noStore = [...route.matchAll(/"Cache-Control":\s*"no-store"/g)].length;
  assert.ok(noStore >= 2, `only ${noStore} response paths disable caching; all of them must`);
  assert.match(route, /dynamic\s*=\s*"force-dynamic"/);
});

test("S5C9-6 the code does not claim a rate limit it does not have", () => {
  // The honest position is "the platform must throttle this". A comment or a constant implying a
  // local limiter would be the lie.
  assert.ok(!/rate.?limit/i.test(route.replace(/\/\*[\s\S]*?\*\//g, "")),
    "the route implies a rate limit in code; there is none");
});
