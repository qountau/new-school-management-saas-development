/**
 * Section 4, cycle 14 — the browser/cache question, answered against a production build.
 *
 * The owner asked: "force a logout and verify the service worker does not serve cached private
 * data from the previous user."
 *
 * MEASURED on `next start` this cycle (recorded here so it can be re-run):
 *   /login      200  Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate
 *   /dashboard  307  (redirect to /login) ... same no-store
 *   /students   307  ... same no-store
 *   /offline    200  ... same no-store
 *   /sw.js      200  no-cache, no-store, must-revalidate  + Service-Worker-Allowed: /
 *   /api/export/students   401  cache-control: no-store
 *   /api/cron/retention    401  no cache-control  -> NOT A FINDING (see below)
 *   /api/files/<id>        307  no cache-control  -> NOT A FINDING (see below)
 *   /api/auth/ok           200  no cache-control  -> NOT A FINDING (see below)
 *
 * A missing Cache-Control is only an exposure when a COMPLIANT shared cache would store the
 * response. RFC 9111 allows heuristic freshness only for 200, 203, 204, 206, 300, 301, 308,
 * 404, 405, 410, 414 and 501. Of the three responses without the header, 401 and 307 are not
 * in that list, and the single 200 (`/api/auth/ok`) carries a constant {"ok":true} from Better
 * Auth's liveness probe — no user, no school, no data. So there is nothing here to cache and
 * nothing to leak, which is why this is an observation and not a finding.
 *
 * The service worker is covered behaviourally in section4-cycle11-token-retention.test.mjs
 * (C11-12): pages, API routes and POSTs bypass the cache; only the shell is stored.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const config = readFileSync("next.config.ts", "utf8");

test("C14-1 the security headers are applied to every path", () => {
  for (const header of ["Content-Security-Policy", "Strict-Transport-Security", "X-Content-Type-Options",
    "X-Frame-Options", "Referrer-Policy", "Permissions-Policy", "Cross-Origin-Opener-Policy"]) {
    assert.ok(config.includes(header), `${header} is no longer set`);
  }
  assert.match(config, /source:\s*"\/:path\*",\s*headers:\s*securityHeaders/);
});

test("C14-2 the CSP keeps its containment directives", () => {
  const csp = config.slice(config.indexOf("const csp"), config.indexOf("const securityHeaders"));
  for (const directive of ["object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'", "sandbox "]) {
    assert.ok(csp.includes(directive), `CSP lost ${directive}`);
  }
  // unsafe-eval belongs to the dev server only; production must not add it.
  assert.match(csp, /script-src 'self' 'unsafe-inline'\$\{isProd \? "" : " 'unsafe-eval'"\}/,
    "unsafe-eval is no longer gated on the build mode");
});

test("C14-3 the service worker itself is never cached, so a fix reaches every device", () => {
  assert.match(config, /source:\s*"\/sw.js",\s*headers:\s*\[\{\s*key:\s*"Cache-Control",\s*value:\s*"no-cache, no-store, must-revalidate"\s*\}/);
});

test("C14-4 the offline page the worker precaches cannot carry school data", () => {
  const page = readFileSync("src/app/offline/page.tsx", "utf8");
  // It is the ONLY page the worker stores; a query or a session read here would put tenant data
  // in the cache on every device.
  assert.ok(!/getCtx|requireSchool|withUser|from "@\/dal/.test(page),
    "the offline page now reads tenant data — the service worker would cache it");
});

test("C14-5 authenticated pages are not statically rendered without a request", () => {
  // The app layout calls requireSchool(), which reads cookies; that is what makes every page
  // under (app) dynamic. If that call ever disappears, pages become static shells and the
  // measured no-store would be the only thing standing between a CDN and a shared page.
  const layout = readFileSync("src/app/(app)/layout.tsx", "utf8");
  assert.match(layout, /await requireSchool\(\)/, "the app layout no longer resolves the session");
});
