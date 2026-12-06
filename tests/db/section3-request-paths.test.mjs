// Section 3 F3/F4 — BEHAVIOURAL regression tests against the real code paths.
//
// Test double, disclosed: the export route resolves its tenant/permissions through
// `getCtx()` (server session). Only that boundary is replaced — the request handler
// body, the guard, the SQL, `withUser`, `log_export` and the CSV writer are the real
// ones. Everything else (the student list) runs entirely against the database.
//
// The unit suite proves the predicate; this suite proves the request. It calls the
// actual DAL and the actual route handler with a prototype member name and requires
// a clean "not found"/fallback instead of a 500.
//
// MEASURED BEFORE THE FIX (fresh database, authenticated staff context):
//   GET /api/export/toString                -> 500, Postgres error 22P02/42883 from the
//                                              inherited function body used as a table
//   /students?sort=toString                 -> 500, Postgres 42601
//                                              `syntax error at or near "Object"` /
//                                              `"toString"`, from ORDER BY emitting
//                                              Function.prototype.toString source.
import "dotenv/config";
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import Module from "node:module";
import pg from "pg";

// The route handler imports the auth module, which requires these at load time.
process.env.BETTER_AUTH_SECRET ||= "t".repeat(40);
process.env.UPLOAD_INTENT_SECRET ||= "u".repeat(40);
process.env.APP_URL ||= "http://127.0.0.1:3100";

// Double ONLY the session resolver; the route body itself stays real.
const CURRENT = { ctx: null };
const contextStub = {
  can: (c, perm) => (typeof perm === "string" ? c.perms.has(perm) : perm.some((p) => c.perms.has(p))),
  getCtx: async () => CURRENT.ctx,
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "@/lib/context") return contextStub;
  return load.call(this, request, ...rest);
};

const { listStudents } = await import("../../src/dal/students.ts");
const { GET } = await import("../../src/app/api/export/[kind]/route.ts");

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const tag = randomUUID().slice(0, 8);
let schoolId, ownerId, ctx;

// Setup uses a COMMITTED identity (register_school must persist); requests use a
// rolled-back one, so the suite leaves nothing behind.
const asUserCommitted = async (userId, fn) => {
  await c.query("begin");
  let out;
  try {
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [userId]);
    out = await fn();
    await c.query("commit");
  } catch (e) { await c.query("rollback"); throw e; }
  return out;
};
const asUser = async (userId, fn) => {
  await c.query("begin");
  try {
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [userId]);
    return await fn();
  } finally {
    await c.query("rollback");
  }
};

before(async () => {
  await c.connect();
  await c.query("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");
  ownerId = (await c.query("insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`proto.${tag}@t.local`])).rows[0].id;
  schoolId = await asUserCommitted(ownerId, async () => {
    const id = (await c.query("select public.register_school($1,$2,'primary') s", [`Proto ${tag}`, `proto-${tag}`])).rows[0].s;
    return id;
  });
  const perms = ["students.view", "students.manage", "finance.view", "reports.export", "documents.view"];
  ctx = { userId: ownerId, schoolId, perms: new Set(perms), roles: ["owner"], school: { schoolId }, settings: {} };
  CURRENT.ctx = ctx;
  // a couple of students so the list query has work to do
  for (const name of ["Amina", "Baraka", "Chausiku"]) {
    await asUserCommitted(ownerId, () => c.query(
      "insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,$2,'Test','female','2018-01-01')",
      [schoolId, name],
    ));
  }
});

after(async () => {
  // See section3-platform-order-lookup: a school row cannot be deleted (its last
  // active owner is protected), so retire the students and close the school instead,
  // keeping the shared database clean for the suites that assert on global state.
  for (const sql of [
    "delete from public.student_enrollments where school_id=$1",
    "delete from public.students where school_id=$1",
    "update public.schools set status='closed' where id=$1",
  ]) await c.query(sql, [schoolId]).catch(() => undefined);
  await c.query("update public.system_settings set value = 'off' where key = 'self_service_school_registration'").catch(() => undefined);
  await c.end();
});

const request = (kind) =>
  GET(new Request(`http://127.0.0.1/api/export/${encodeURIComponent(kind)}`), { params: Promise.resolve({ kind }) });

test("F3: no prototype name is accepted as an export kind", async () => {
  const statuses = [];
  for (const kind of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
    await asUser(ownerId, async () => {
      const res = await request(kind);
      statuses.push(`${kind}=${res.status}`);
      assert.equal(res.status, 404, `${kind} must be 404 (500 before the fix); got ${res.status} — ${statuses.join(", ")}`);
    });
  }
});

test("F3: a declared export kind still produces a CSV", async () => {
  await asUser(ownerId, async () => {
    const res = await request("students");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
    const body = await res.text();
    assert.match(body, /Amina/, "the seeded students are in the export");
  });
});

test("F4: no prototype name can break the student list ordering", async () => {
  for (const sort of ["toString", "constructor", "hasOwnProperty", "valueOf", "isPrototypeOf", "__proto__"]) {
    const page = await listStudents(ctx, { sort, page: 1 });
    assert.equal(page.total, 3, `sort=${sort} must still list every student`);
    assert.equal(page.list.length, 3);
  }
});

test("F4: declared sort keys and a junk key agree with the default ordering", async () => {
  const names = (p) => p.list.map((s) => s.first_name);
  const byName = await listStudents(ctx, { sort: "name", page: 1 });
  assert.deepEqual(names(byName), ["Amina", "Baraka", "Chausiku"]);
  for (const sort of ["", "Name", "admission; drop table students", "name'--", undefined]) {
    const p = await listStudents(ctx, { sort, page: 1 });
    assert.deepEqual(names(p), names(byName), `sort=${String(sort)} must fall back to the name ordering`);
  }
  const desc = await listStudents(ctx, { sort: "name", dir: "desc", page: 1 });
  assert.deepEqual(names(desc), ["Chausiku", "Baraka", "Amina"], "the direction flag still works");
});
