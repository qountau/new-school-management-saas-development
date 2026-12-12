// Section 1 cycle R16 — the shape of the runtime-configuration answer.
//
// Finding S1-006. The detail has always lived at `checks.runtime_configuration`, but the field an
// operator reaches for first is a top-level `missing`. Reading `response.missing` therefore returned
// `undefined` for every configuration state — including a healthy one — and `undefined` reads
// exactly like "this build does not have the field", which is what started an investigation into a
// deployment that had never been at fault. The fix mirrors the names to the top level; these tests
// pin both the mirror and the nested contract, so neither can drift away from the other.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
// Static import, as the neighbouring health-route suite does: the module must be resolved while
// the Next loader (tests/storage/register.mjs) is in place, not lazily from inside a test body.
import { GET } from "../../src/app/api/health/route.ts";
import { pool } from "../../src/db/index.ts";
import { authPool } from "../../src/db/auth.ts";

const saved = {};
const KEYS = ["APP_URL", "DB_APP_ROLE", "UPLOAD_INTENT_SECRET", "BETTER_AUTH_SECRET", "CRON_SECRET"];

before(() => {
  for (const k of KEYS) saved[k] = process.env[k];
});
after(async () => {
  await Promise.all([pool.end().catch(() => {}), authPool.end().catch(() => {})]);
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
beforeEach(() => {
  for (const k of KEYS) process.env[k] = "x".repeat(40);
  process.env.APP_URL = "https://example.invalid";
  process.env.DB_APP_ROLE = "authenticated";
});

const body = async () => (await GET()).json();

test("a fully configured deployment exposes neither missing nor blank", async () => {
  const b = await body();
  assert.deepEqual(b.checks.runtime_configuration, { status: "ok" });
  assert.equal(b.missing, undefined, "nothing is missing, so the field must be absent, not []");
  assert.equal(b.blank, undefined);
});

test("an ABSENT variable is named at both the nested and the top level", async () => {
  delete process.env.APP_URL;
  const b = await body();
  assert.deepEqual(b.checks.runtime_configuration, {
    status: "error",
    code: "required_configuration_missing",
    missing: ["APP_URL"],
  });
  assert.deepEqual(b.missing, ["APP_URL"], "the top level must name the same variable");
  assert.equal(b.blank, undefined, "an absent variable is not blank");
});

test("a BLANK variable is blank, never missing, at both levels", async () => {
  process.env.APP_URL = "   ";
  const b = await body();
  assert.deepEqual(b.checks.runtime_configuration, {
    status: "error",
    code: "required_configuration_missing",
    missing: [],
    blank: ["APP_URL"],
  });
  assert.deepEqual(b.blank, ["APP_URL"]);
  assert.deepEqual(b.missing, [], "present-but-empty must never be reported as absent");
});

test("the response names variables and never echoes a value", async () => {
  // Every value here is a distinctive nonsense string; if any reaches the body, this fails.
  const marker = "zzz-should-never-appear-zzz";
  process.env.APP_URL = marker;
  process.env.UPLOAD_INTENT_SECRET = marker;
  process.env.BETTER_AUTH_SECRET = marker;
  delete process.env.DB_APP_ROLE;
  const b = await body();
  const json = JSON.stringify(b);
  assert.ok(!json.includes(marker), "a configured value reached the response body");
  assert.ok(json.includes("DB_APP_ROLE"), "the missing variable must be named");
});

test("missing and blank are disjoint even when both faults exist at once", async () => {
  delete process.env.APP_URL;
  process.env.DB_APP_ROLE = "";
  const b = await body();
  assert.deepEqual(b.missing, ["APP_URL"]);
  assert.deepEqual(b.blank, ["DB_APP_ROLE"]);
  const overlap = b.missing.filter((n) => b.blank.includes(n));
  assert.deepEqual(overlap, [], "a name must not appear in both lists");
});
