/**
 * Section 4, cycle 5 — the retention cron's HTTP contract.
 *
 * The job deletes irreversibly, so the route must not be able to run live by accident. Two
 * properties, both MEASURED on a production build (`next start`) after being fixed:
 *
 *   * a GET only ever reports. With `?dry_run=false` accepted on GET, a cron retry — Vercel
 *     re-invokes the same URL after a timeout — would have run a second irreversible purge.
 *   * without CRON_SECRET the route refuses, rather than running open.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync("src/app/api/cron/retention/route.ts", "utf8");

test("V1 a live purge requires POST, not GET", () => {
  // The decision must be expressed in terms of the method, not only the query string.
  assert.match(src, /req\.method\s*===\s*"POST"/, "the route never looks at the HTTP method");
  assert.match(src, /dryRun\s*=\s*!\(wantsLive\s*&&\s*isPost\)/,
    "dry_run is not gated on both the query string and the method");
});

test("V2 the default is a dry run", () => {
  assert.match(src, /get\("dry_run"\)\s*===\s*"false"/, "the live purge is not opt-in");
  assert.ok(!/get\("dry_run"\)\s*!==\s*"true"/.test(src), "the default is inverted: live unless asked otherwise");
});

test("V3 the route refuses when CRON_SECRET is unset, and compares with bearerMatches", () => {
  assert.match(src, /if\s*\(!secret\)\s*return\s+NextResponse\.json\(\{\s*error:\s*"Cron unavailable"\s*\},\s*\{\s*status:\s*503\s*\}\)/);
  assert.match(src, /bearerMatches\(req\.headers\.get\("authorization"\),\s*secret\)/);
  assert.match(src, /status:\s*401/);
});

test("V4 the route is bounded and Node-runtime only", () => {
  assert.match(src, /runtime\s*=\s*"nodejs"/);
  assert.match(src, /maxDuration\s*=\s*60/);
  assert.match(src, /dynamic\s*=\s*"force-dynamic"/);
});

test("V5 no wildcard CORS and no caching on a delete endpoint", () => {
  assert.ok(!/Access-Control-Allow-Origin/.test(src), "the cron route sets a CORS header");
  assert.ok(!/s-maxage|stale-while-revalidate/.test(src), "the cron route sets a shared cache directive");
});
