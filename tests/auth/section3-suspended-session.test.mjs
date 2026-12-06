// Section 3 — "a suspended teacher attempts to reuse an existing browser session".
//
// The database half (no rows, no capability) is proven in
// tests/db/section3-identity-lifecycle.test.mjs. This probes the HTTP half against a
// PRODUCTION build: mint a real Better Auth session, use it while active, then
// suspend the membership and replay the same cookie.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import pg from "pg";

const DB = process.env.DATABASE_URL;
const PORT = Number(process.env.S3_PROBE_PORT ?? 3323);
const BASE = `http://127.0.0.1:${PORT}`;
const tag = randomUUID().slice(0, 8);
const email = `s3-suspended-${tag}@s3.test.local`;
const password = "Suspended-Session-77!";

const root = new pg.Client({ connectionString: DB });
let server, cookie, userId, schoolId, membershipId, ownerUserId, teacherRole;

const post = (path, body, ck) => fetch(`${BASE}${path}`, {
  method: "POST", redirect: "manual",
  headers: { "content-type": "application/json", origin: "https://example.invalid", ...(ck ? { cookie: ck } : {}) },
  body: JSON.stringify(body),
});
const get = (path, ck) => fetch(`${BASE}${path}`, { redirect: "manual", headers: ck ? { cookie: ck } : {} });

// This probe needs a PRODUCTION build (`next start`). CI runs test:auth before the
// build step, so on a machine with no .next there is nothing honest to measure:
// skip loudly instead of failing the suite for an environment reason.
const HAS_BUILD = existsSync(new URL("../../.next/BUILD_ID", import.meta.url));

before(async () => {
  if (!HAS_BUILD) return;
  await root.connect();
  server = spawn("npx", ["next", "start", "-p", String(PORT), "-H", "0.0.0.0"], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: "production", APP_URL: "https://example.invalid", PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group, so teardown can kill the whole tree
  });
  let log = "";
  server.stdout.on("data", (d) => { log += d; });
  server.stderr.on("data", (d) => { log += d; });
  for (let i = 0; i < 60; i += 1) {
    try { await fetch(`${BASE}/login`); break; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  if (!log.includes("Ready") && !log.includes("started server")) console.warn("[probe] server log tail:", log.slice(-400));

  await root.query('delete from better_auth."rateLimit"');
  const up = await post("/api/auth/sign-up/email", { email, password, name: "Suspended Teacher" });
  const body = await up.json();
  assert.ok(body.user?.id, `sign-up failed: ${JSON.stringify(body)}`);
  userId = body.user.id;
  await root.query('update better_auth."user" set "emailVerified"=true where id=$1', [userId]);
  await root.query(`select public.sync_better_auth_identity($1::uuid,$2,$3)`, [userId, email, "Suspended Teacher"]);

  // place them in a school as a teacher, through the real onboarding path
  const platform = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [platform, `plat.${tag}@s3.test.local`]);
  await root.query("insert into public.platform_admins(user_id) values($1)", [platform]);
  const owner = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [owner, `own.${tag}@s3.test.local`]);
  await root.query("begin");
  await root.query("set local role authenticated");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [platform]);
  schoolId = (await root.query("select public.platform_create_school($1,$2,$3,'primary') s", [owner, `S3 Suspend ${tag}`, `s3-sus-${tag}`])).rows[0].s;
  await root.query("commit");
  assert.ok(schoolId, "school was created");
  teacherRole = (await root.query("select id from public.roles where school_id=$1 and key='teacher'", [schoolId])).rows[0].id;
  await root.query("begin");
  await root.query("set local role authenticated");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [owner]);
  await root.query("select public.add_school_member($1,$2,$3)", [schoolId, email, teacherRole]);
  await root.query("commit");
  membershipId = (await root.query("select id from public.school_memberships where school_id=$1 and user_id=$2", [schoolId, userId])).rows[0].id;
  assert.ok(membershipId, "teacher membership exists");
  ownerUserId = (await root.query("select user_id from public.school_memberships where school_id=$1 and user_id<>$2 order by created_at limit 1", [schoolId, userId])).rows[0].user_id;
});

after(async () => {
  // `next start` spawns children; killing only the parent leaves them holding the port
  // and the event loop, which made the test process hang after passing.
  if (server?.pid) {
    try { process.kill(-server.pid, "SIGKILL"); } catch { server.kill("SIGKILL"); }
  }
  server?.stdout?.destroy();
  server?.stderr?.destroy();
  await root.end().catch(() => undefined);
});

test("S3-05: the same cookie is accepted while active and refused once the member is REMOVED", { skip: HAS_BUILD ? false : "no production build (.next) — run `npm run build` first" }, async () => {
  await root.query('delete from better_auth."rateLimit"');
  const signIn = await post("/api/auth/sign-in/email", { email, password });
  const raw = signIn.headers.getSetCookie?.() ?? [];
  cookie = raw.map((v) => v.split(";", 1)[0]).join("; ");
  assert.ok(cookie, `sign-in did not mint a cookie (status ${signIn.status})`);

  const active = await get("/dashboard", cookie);
  assert.equal(active.status, 200, `an active teacher must reach the dashboard (got ${active.status})`);

  await root.query("begin");
  await root.query("set local role authenticated");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerUserId]);
  await root.query("select public.remove_member($1)", [membershipId]);
  await root.query("commit");

  const afterRemove = await get("/dashboard", cookie);
  assert.notEqual(afterRemove.status, 200, "a removed member still reached the dashboard with an old cookie");
  const location = afterRemove.headers.get("location") ?? "";
  assert.ok(afterRemove.status === 307 || afterRemove.status === 302 || afterRemove.status === 303,
    `expected a redirect, got ${afterRemove.status}`);
  assert.match(location, /join|login|suspended/, `redirected to ${location}`);
  const html = await afterRemove.text();
  assert.ok(!html.includes("S3 Suspend"), "the refusal leaked the school name");
});

test("S3-04: the same cookie is accepted while active and refused once the membership is SUSPENDED", { skip: HAS_BUILD ? false : "no production build (.next) — run `npm run build` first" }, async () => {
  // The removal test consumed the first membership, so re-add the same person.
  await root.query("begin");
  await root.query("set local role authenticated");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerUserId]);
  await root.query("select public.add_school_member($1,$2,$3)", [schoolId, email, teacherRole]);
  await root.query("commit");
  const m = (await root.query("select id from public.school_memberships where school_id=$1 and user_id=$2 and status='active' order by created_at desc limit 1", [schoolId, userId])).rows[0].id;
  assert.ok(m, "fixture: the re-added membership");

  await root.query('delete from better_auth."rateLimit"');
  const signIn = await post("/api/auth/sign-in/email", { email, password });
  const ck = (signIn.headers.getSetCookie?.() ?? []).map((v) => v.split(";", 1)[0]).join("; ");
  assert.ok(ck, "signed in");
  assert.equal((await get("/dashboard", ck)).status, 200, "active member reaches the dashboard");

  await root.query("begin");
  await root.query("set local role authenticated");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerUserId]);
  await root.query("select public.set_membership_status($1,'suspended')", [m]);
  await root.query("commit");

  const after = await get("/dashboard", ck);
  assert.notEqual(after.status, 200, "a suspended member still reached the dashboard with an old cookie");
  assert.equal(after.status, 307, `expected a redirect, got ${after.status}`);
  assert.match(after.headers.get("location") ?? "", /suspended/, "a suspended member was not sent to the suspension notice");
  assert.ok(!(await after.text()).includes("S3 Suspend"), "the refusal leaked the school name");
});
