/**
 * Section 6, cycle 12 — consent for documents that did not exist (S6-18).
 *
 * MEASURED BEFORE, against a production build (`next build` + `next start`):
 *
 *   GET /register  -> 200, containing a required checkbox:
 *                     "I agree to the terms of use and privacy notice"
 *   GET /terms     -> 404
 *   GET /privacy   -> 404
 *   GET /legal     -> 404
 *
 * and the sentence was plain text, not a link. The server enforced the checkbox
 * (`accept: z.literal("on")` in src/app/(auth)/actions.ts), so every account was created on a
 * consent to a document with no address. For a product holding children's records — where the
 * school is the controller and the platform the processor — that is a consent record that points
 * nowhere.
 *
 * These tests fetch the built pages over HTTP rather than reading the source, because the defect
 * was "the URL 404s", which only a request can show. When no server is running the suite starts
 * one on a spare port and stops it again.
 *
 * NOT VERIFIED: real screen-reader announcement of the new description, and the rendered pixels.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";

const PORT = Number(process.env.CYCLE12_PORT ?? 3199);
const BASE = `http://127.0.0.1:${PORT}`;
let server = null;

const up = async (path) => {
  try {
    const r = await fetch(`${BASE}${path}`, { redirect: "manual" });
    return { status: r.status, body: await r.text() };
  } catch {
    return null;
  }
};

before(async () => {
  if (await up("/login")) return; // already serving
  server = spawn("npx", ["next", "start", "-p", String(PORT), "-H", "127.0.0.1"], {
    cwd: process.cwd(), env: process.env, stdio: "ignore", detached: true,
  });
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    if (await up("/login")) return;
  }
  throw new Error("the production server did not start; run `npm run build` first");
});

after(async () => {
  if (server) { try { process.kill(-server.pid, "SIGTERM"); } catch { /* already gone */ } }
});

test("S6C18-1 the documents consent refers to are served, not 404", async () => {
  for (const path of ["/terms", "/privacy"]) {
    const res = await up(path);
    assert.ok(res, `${path} did not answer`);
    assert.equal(res.status, 200, `consent refers to ${path}, so it must be served (got ${res.status})`);
  }
});

test("S6C18-2 the consent label links to both documents", async () => {
  const res = await up("/register");
  assert.equal(res.status, 200);
  assert.match(res.body, /href="\/terms"/, "the terms link is missing from the register form");
  assert.match(res.body, /href="\/privacy"/, "the privacy link is missing from the register form");
});

test("S6C18-3 no label wraps a link, which would toggle the checkbox when the link is clicked", async () => {
  const res = await up("/register");
  const labels = res.body.match(/<label[^>]*>[\s\S]*?<\/label>/g) ?? [];
  assert.ok(labels.length > 0, "the register form must still have labels");
  const bad = labels.filter((l) => /<a\s|<button/.test(l));
  assert.deepEqual(bad, [],
    "a <label> must not contain interactive content other than its own control: " +
    bad.map((b) => b.slice(0, 120)).join(" | "));
});

test("S6C18-4 the consent checkbox points at the documents it describes", async () => {
  const res = await up("/register");
  const cb = /<input id="([^"]+)"[^>]*type="checkbox"[^>]*aria-describedby="([^"]+)"/.exec(res.body);
  assert.ok(cb, "the consent checkbox must declare what describes it");
  assert.ok(res.body.includes(`id="${cb[2]}"`),
    `aria-describedby points at ${cb[2]}, which is not in the document`);
});

test("S6C18-5 the documents are translated, not English-only", async () => {
  const terms = await fetch(`${BASE}/terms`, { headers: { cookie: "lang=sw" } }).then((r) => r.text());
  assert.match(terms, /Masharti ya matumizi/, "the Swahili terms title is missing");
  assert.match(terms, /Bado si ya mwisho/, "the Swahili placeholder note is missing");
  const privacy = await fetch(`${BASE}/privacy`, { headers: { cookie: "lang=sw" } }).then((r) => r.text());
  assert.match(privacy, /Taarifa ya faragha/, "the Swahili privacy title is missing");
});
