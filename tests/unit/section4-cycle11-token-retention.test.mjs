/**
 * Section 4, cycle 11 — the client half of C11-01.
 *
 * The database bound alone is not enough: the token would still sit in localStorage after
 * logout, and the component would keep requesting it. `tokenIsSpent` is the rule that decides
 * when the stored capability is worthless and must be dropped — the same 24 hours the server
 * enforces, expressed once.
 *
 * This suite also states the property the service worker must have, because the browser
 * question the owner asked ("force a logout, does the SW serve the previous user's data?") has
 * to be answered by the worker's own fetch logic. No browser binary can be installed in this
 * environment (playwright download fails), so the handler is exercised against a stubbed
 * Cache API instead of being asserted from source.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const HOUR = 60 * 60 * 1000;
const now = Date.now();

// The function is exported from a client component; importing it would pull in React in a
// node:test context, so the source is read and evaluated in isolation. If the rule moves, this
// test moves with it.
const componentSource = readFileSync("src/components/subscription/platform-payment-checkout.tsx", "utf8");
// take the function body by brace matching: it is the last thing before the component and
// carries inline comments, so a slice between markers goes wrong quietly.
const start = componentSource.indexOf("export function tokenIsSpent");
// The body is brace-matched rather than sliced between markers: the function carries inline
// comments and a TS signature, and a one-character slip here fails as "unexpected token"
// instead of as a test.
const bodyStart = componentSource.indexOf("{", componentSource.indexOf("}): boolean", start));
let depth = 0, end = bodyStart;
for (let i = bodyStart; i < componentSource.length; i++) {
  if (componentSource[i] === "{") depth++;
  else if (componentSource[i] === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
}
const body = componentSource.slice(bodyStart, end);
// RECOVERY_WINDOW_MS is read from the component's own source, not restated here, so the two
// numbers cannot drift apart.
const windowSource = componentSource.match(/const RECOVERY_WINDOW_MS = ([^;]+);/)[1];
const tokenIsSpent = new Function(
  `const TERMINAL = ["paid","failed","cancelled","expired"]; const RECOVERY_WINDOW_MS = ${windowSource}; function tokenIsSpent(order)${body}; return tokenIsSpent;`,
)();

test("C11-7 a live order is never treated as spent", () => {
  assert.equal(tokenIsSpent({ status: "pending", window_ends_at: new Date(now - 10 * HOUR).toISOString() }), false);
  assert.equal(tokenIsSpent({ status: "processing", window_ends_at: null }), false);
});

test("C11-8 an expired order keeps its token for the recovery window, then loses it", () => {
  const justClosed = new Date(now - 2 * HOUR).toISOString();
  assert.equal(tokenIsSpent({ status: "expired", window_ends_at: justClosed }), false,
    "a late payment two hours old must still find its order");
  const past = new Date(now - 25 * HOUR).toISOString();
  assert.equal(tokenIsSpent({ status: "expired", window_ends_at: past }), true,
    "the token outlived the window the server honours");
});

test("C11-9 paid, failed and cancelled tokens never linger", () => {
  for (const status of ["paid", "failed", "cancelled"]) {
    assert.equal(tokenIsSpent({ status, window_ends_at: new Date(now - 60_000).toISOString() }), true);
  }
});

test("C11-10 a missing or unreadable window defers to the server instead of guessing", () => {
  // The server still answers 404 past the window; the client must not drop a token it cannot
  // judge, because that would strand a genuine late payment.
  assert.equal(tokenIsSpent({ status: "expired", window_ends_at: null }), false);
  assert.equal(tokenIsSpent({ status: "expired", window_ends_at: "not-a-date" }), false);
});

test("C11-11 the window is the server's 24 hours, not a second number", () => {
  assert.match(componentSource, /RECOVERY_WINDOW_MS = 24 \* 60 \* 60 \* 1000/);
});

// ---------------------------------------------------------------- service worker
test("C11-12 page navigations, API data and non-GET requests bypass the cache", async () => {
  const swSource = readFileSync("public/sw.js", "utf8");
  const stored = new Map();
  const cacheApi = {
    async put(req, res) { stored.set(typeof req === "string" ? req : req.url, res); },
    async addAll(list) { for (const l of list) stored.set(l, { body: l }); },
    async match(req) { return stored.get(typeof req === "string" ? req : req.url); },
  };
  const handlers = {};
  const fetched = [];
  const sandbox = {
    self: { addEventListener: (n, f) => { handlers[n] = f; }, skipWaiting() {}, clients: { claim() {} }, location: { origin: "https://app.test" } },
    caches: { open: async () => cacheApi, keys: async () => ["static-v1"], delete: async () => true, match: async (k) => stored.get(k) },
    URL,
    Response: { error: () => ({ error: true, cached: false }) },
    fetch: async (req) => { fetched.push(req.url); return { ok: true, clone() { return this; }, url: req.url }; },
    Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(swSource, sandbox);

  const respond = async (request) => {
    let out;
    handlers.fetch({ request, respondWith: (p) => { out = p; } });
    return out === undefined ? null : await out;
  };

  // a signed-in page: goes to the network, and nothing is cached
  const page = await respond({ method: "GET", mode: "navigate", url: "https://app.test/students" });
  assert.equal(page.url, "https://app.test/students");
  assert.equal(stored.has("https://app.test/students"), false, "an authenticated page was written to the cache");

  // API data and exports: the handler does not intervene at all
  for (const url of ["https://app.test/api/export/students", "https://app.test/api/files/abc"]) {
    assert.equal(await respond({ method: "GET", mode: "cors", url }), null, `${url} was served from the service worker`);
  }
  // server actions are POSTs
  assert.equal(await respond({ method: "POST", mode: "cors", url: "https://app.test/students" }), null);

  // the PWA shell still survives offline: static assets are cached
  const asset = await respond({ method: "GET", mode: "no-cors", url: "https://app.test/_next/static/chunk.js" });
  assert.ok(asset);
  assert.ok(stored.has("https://app.test/_next/static/chunk.js"), "the app shell was not cached; the PWA would break offline");

  // and nothing under /api or a page URL is ever in the cache
  const cacheKeys = [...stored.keys()];
  assert.deepEqual(cacheKeys.filter((k) => k.includes("/api/")), []);
  assert.deepEqual(cacheKeys.filter((k) => k.includes("/students")), []);
});

test("C11-13 logout does not need to clear the static cache, because it holds no school data", () => {
  const swSource = readFileSync("public/sw.js", "utf8");
  // The precache list is the whole of what a fresh worker stores. If a page, an API route or a
  // receipt ever appears here, this test is the place it gets caught.
  const precache = swSource.match(/const PRECACHE = \[(.*?)\];/s)[1];
  const entries = precache.split(",").map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(entries, ['"/offline"', '"/icons/icon-192.png"', '"/icons/icon-512.png"']);
  assert.ok(!/\/api\/|\/students|\/finance/.test(precache));
});
