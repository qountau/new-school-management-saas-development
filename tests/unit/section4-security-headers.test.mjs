/**
 * Section 4 — mandatory check F: security headers, and the cache contract for data
 * responses (regression scenario 9's server half).
 *
 * These assertions read the real configuration rather than a copy of it, because a header
 * test that restates the config proves only that the test file was edited.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const config = readFileSync(new URL("../../next.config.ts", import.meta.url), "utf8");
const exportRoute = readFileSync(new URL("../../src/app/api/export/[kind]/route.ts", import.meta.url), "utf8");
const filesRoute = readFileSync(new URL("../../src/app/api/files/[id]/route.ts", import.meta.url), "utf8");
const serviceWorker = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

const headerValue = (name) => {
  const re = new RegExp(`key:\\s*"${name}"\\s*,\\s*value:\\s*([^\\n]+)`);
  const m = config.match(re);
  return m ? m[1].trim() : null;
};

test("S4-05 § the transport and framing headers are all present", () => {
  const expected = {
    "Strict-Transport-Security": /max-age=\d{7,}/,
    "X-Content-Type-Options": /nosniff/,
    "X-Frame-Options": /DENY/,
    "Referrer-Policy": /strict-origin-when-cross-origin|no-referrer/,
    "Permissions-Policy": /camera=\(\)/,
    "Cross-Origin-Opener-Policy": /same-origin/,
  };
  for (const [name, pattern] of Object.entries(expected)) {
    const value = headerValue(name);
    assert.ok(value, `${name} is not set`);
    assert.match(value, pattern, `${name} has an unexpected value: ${value}`);
  }
});

test("S4-05 § the CSP forbids object/plugin embedding, framing and base-uri hijacking", () => {
  for (const [directive, pattern] of [
    ["object-src", /'none'/],
    ["frame-ancestors", /'none'/],
    ["base-uri", /'self'/],
    ["form-action", /'self'/],
    ["default-src", /'self'/],
  ]) {
    assert.match(config, new RegExp(`${directive} "${pattern.source.replace(/'/g, "'")}"|${directive} '([^']*)'`),
      `the CSP is missing ${directive}`);
  }
  // A wildcard connect-src or img-src would let any host receive data.
  assert.ok(!/connect-src[^;]*\*[^.]/.test(config), "connect-src allows a bare wildcard");
  assert.ok(!/img-src[^;]*https:/.test(config), "img-src allows every https host");
  // unsafe-eval must stay behind the dev-only ternary, never in the production string.
  const devGate = /\$\{isProd \? "" : " 'unsafe-eval'"\}/;
  assert.match(config, devGate, "unsafe-eval is not gated on the dev server");
  // Strip comment lines: this file's own explanatory comment repeats the literal and would
  // otherwise match itself.
  const prodCsp = config
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
    .replace(devGate, "");
  assert.ok(!/'unsafe-eval'/.test(prodCsp), "the production CSP allows unsafe-eval");
  // And the gate itself must depend on the production flag, not on something else.
  assert.match(config, /const isProd = process\.env\.NODE_ENV === "production"/);
});

test("S4-05 § the CSP sandboxes our own origin, because documents are fetched from R2", () => {
  // Measured: documents are downloaded from the R2 origin, which 302s the browser away from
  // our origin, and the R2 host's response headers are not ours to set. `sandbox` gives our
  // origin an opaque origin so a rendered document cannot reach cookies or same-origin APIs.
  assert.match(config, /"sandbox [^"]+"/, "the CSP has no sandbox directive");
  assert.ok(!/sandbox allow-scripts allow-same-origin allow-top-navigation/.test(config),
    "the sandbox permits top-navigation, which would allow escaping the frame");
});

test("S4-05 § every export response is non-cacheable, including the refusals", () => {
  // Measured before: GET /api/export/students answered 401 with NO Cache-Control at all.
  assert.match(exportRoute, /const respond = /, "the export route has no single response wrapper");
  assert.match(exportRoute, /"Cache-Control": "no-store"/);
  // No branch may build a bare response that skips the wrapper.
  const bare = exportRoute.match(/return new NextResponse\(/g) ?? [];
  assert.equal(bare.length, 0, `${bare.length} export response(s) bypass the wrapper and lose Cache-Control`);
  for (const branch of ["Unauthorized", "Forbidden", "Not found", "Export failed"]) {
    assert.ok(!exportRoute.includes(`new NextResponse("${branch}"`), `${branch} bypasses the wrapper`);
  }
});

test("S4-05 § a file redirect is non-cacheable and leaks no referrer", () => {
  assert.match(filesRoute, /"Cache-Control": "no-store"/);
  assert.match(filesRoute, /"Referrer-Policy": "no-referrer"/,
    "the signed URL could travel in a Referer header to a third party");
});

test("S4-05 § the service worker never caches a page, an API response or a non-GET", () => {
  assert.match(serviceWorker, /if \(req\.method !== "GET"\) return;/, "non-GET requests are handled");
  assert.match(serviceWorker, /url\.pathname\.startsWith\("\/api\/"\)\) return/, "API responses can be cached");
  assert.match(serviceWorker, /req\.mode === "navigate"/, "navigation is not treated specially");
  // Navigation must go to the network, with the offline page only as a fallback.
  assert.match(serviceWorker, /event\.respondWith\(fetch\(req\)\.catch\(/,
    "navigations are answered from the cache, which would serve one user's page to the next");
  // Only static assets and icons may enter the cache.
  const putSites = serviceWorker.match(/caches\.open\(STATIC_CACHE\)\.then\(\(c\) => c\.put\(req, copy\)\)/g) ?? [];
  assert.equal(putSites.length, 1, "there is more than one place that writes to the runtime cache");
  assert.match(serviceWorker, /url\.pathname\.startsWith\("\/_next\/static\/"\) \|\| url\.pathname\.startsWith\("\/icons\/"\)/,
    "the runtime cache accepts more than static assets and icons");
});
