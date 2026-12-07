/**
 * Section 6, cycle 4 — check D, required regression scenario 8: "offline does not expose cached
 * private data".
 *
 * public/sw.js is short and its header claims the right properties — caches only public assets,
 * never HTML, never /api/, never non-GET. A comment is not a test. This harness loads the real
 * worker with a stubbed `self` and `caches` and drives its fetch handler, so the claims are checked
 * against the code that ships rather than against the code someone described.
 *
 * The cases are the ones that would leak: a data-bearing page, an API response, a CSV export, a
 * server action POST, and a cross-origin request.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const ORIGIN = "https://school.example";

/** Run sw.js against a minimal stub and return the handler plus the cache's contents. */
function loadWorker({ networkFails = false, statusFor } = {}) {
  const store = new Map();
  const listeners = {};
  const cache = {
    put: async (req, res) => void store.set(typeof req === "string" ? req : req.url, res),
    match: async (key) => store.get(typeof key === "string" ? key : key.url) ?? undefined,
    addAll: async (urls) => { for (const u of urls) store.set(u, { ok: true, url: u }); },
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const caches = {
    open: async () => cache,
    keys: async () => ["static-v1"],
    delete: async () => true,
    match: async (key) => cache.match(key),
  };
  // A Response-like object: the worker clones the body before caching it, exactly as a real
  // Response does, so the stub must offer clone() or the test is testing a different code path.
  let lastStatus = 200;
  const fetchStub = async (req) => {
    if (networkFails) throw new TypeError("Failed to fetch");
    lastStatus = statusFor ? statusFor(req.url) : 200;
    const res = { ok: lastStatus >= 200 && lastStatus < 300, status: lastStatus, url: req.url };
    res.clone = () => ({ ...res });
    return res;
  };
  const src = readFileSync("public/sw.js", "utf8");
  const fn = new Function("self", "caches", "fetch", "Response", "URL", src);
  fn(self, caches, fetchStub, { error: () => ({ offlineMarker: true }) }, URL);
  return { listeners, store };
}

/** Drive the fetch listener and report whether it took over the request. */
async function handle(req, opts) {
  const { listeners } = loadWorker(opts);
  const handlers = [];
  listeners.fetch({ request: req, respondWith: (p) => handlers.push(p) });
  if (handlers.length === 0) return { handled: false };
  return { handled: true, response: await handlers[0] };
}

const get = (path, extra = {}) => ({ method: "GET", mode: "no-cors", url: ORIGIN + path, ...extra });

test("S6C4-5 a page is never served from the cache", async () => {
  // Signed-in HTML contains student names. The only permitted cache use for a page is the static
  // offline fallback when the network is gone.
  const live = await handle(get("/students", { mode: "navigate" }));
  assert.equal(live.handled, true);
  assert.equal(live.response.url, ORIGIN + "/students", "a navigation was answered from the cache while online");

  const dead = await handle(get("/students", { mode: "navigate" }), { networkFails: true });
  assert.deepEqual(dead.response, { offlineMarker: true }, "offline did not fall back to the static page");
});

test("S6C4-6 API responses and exports are not intercepted at all", async () => {
  for (const path of ["/api/export/students", "/api/cron/heartbeat", "/api/payments/platform/webhook"]) {
    const r = await handle(get(path));
    assert.equal(r.handled, false, `${path} was intercepted; an API response could be cached`);
  }
});

test("S6C4-7 a server action (any non-GET) is never intercepted", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const r = await handle({ method, mode: "cors", url: ORIGIN + "/attendance/take" });
    assert.equal(r.handled, false, `${method} was intercepted; a write could be replayed from cache`);
  }
});

test("S6C4-8 a cross-origin request is left alone", async () => {
  const r = await handle({ method: "GET", mode: "no-cors", url: "https://azampay.example/callback" });
  assert.equal(r.handled, false, "a cross-origin request was intercepted");
});

test("S6C4-9 only hashed build assets and icons are ever written to the cache", async () => {
  const { listeners, store } = loadWorker();
  // The precache is written by `install`; drive it before inspecting the cache.
  await new Promise((resolve) => listeners.install({ waitUntil: (p) => p.then(resolve) }));
  const precached = [...store.keys()].sort();
  assert.deepEqual(precached, ["/icons/icon-192.png", "/icons/icon-512.png", "/offline"],
    `the precache list changed to ${precached.join(", ")}`);

  // A static asset is cached; a page and an API path are not.
  for (const [path, shouldCache] of [["/_next/static/chunks/app.js", true], ["/icons/icon-192.png", true], ["/students/abc", false], ["/api/x", false]]) {
    const before = store.size;
    const h = [];
    listeners.fetch({ request: get(path), respondWith: (p) => h.push(p) });
    if (h.length) await h[0];
    const grew = store.size > before;
    assert.equal(grew, shouldCache, `${path} cache behaviour is wrong (grew=${grew})`);
  }
});

test("S6C4-10 a failed asset fetch does not poison the cache", async () => {
  const { listeners, store } = loadWorker({ networkFails: true });
  const before = store.size;
  const h = [];
  listeners.fetch({ request: get("/_next/static/chunks/app.js"), respondWith: (p) => h.push(p) });
  await assert.rejects(async () => { if (h.length) await h[0]; });
  assert.equal(store.size, before, "an error response was written into the cache");
});
