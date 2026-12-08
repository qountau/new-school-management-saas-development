// Section 6, cycle 20 — S4-06, the accountant half, proven at the REQUEST.
//
// section6-cycle20-bursar-scope proves the rule in the database. This file
// proves what the person actually experiences: the REAL page module is imported
// and called, and `getStudent` really runs against the database under the
// bursar's identity. The only double is the session resolver (`@/lib/context`),
// which is exactly the boundary `section3-request-paths.test.mjs` doubles and for
// the same reason: Node has no request to read a cookie from.
//
// MEASURED BEFORE THE FIX: a bursar opened a pupil with no invoice, no payment
// and no fee record and the profile rendered in full.
//
// MEASURED AFTER: `getStudent` returns null and the page calls `notFound()`,
// which is a 404. It is deliberately NOT `/forbidden`: to the bursar's office a
// pupil with nothing on the ledger does not exist yet.
//
// The second half is the part a narrower rule could have broken: the three
// finance screens the owner named must still render, with names — not a blank
// payer column, not a 500 from a `join public.students` whose rows are gone.
import "dotenv/config";
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import Module from "node:module";
import pg from "pg";
import { sweepSchool } from "./fixture-sweep.mjs";

// The page modules import the auth stack, which needs these at load time.
process.env.BETTER_AUTH_SECRET ||= "t".repeat(40);
process.env.UPLOAD_INTENT_SECRET ||= "u".repeat(40);
process.env.APP_URL ||= "http://127.0.0.1:3100";

const SCHOOL = "00000000-0000-4000-8000-000000d12101";
const BURSAR = "00000000-0000-4000-8000-000000d12110";
const HEADMASTER = "00000000-0000-4000-8000-000000d12111";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 5000 });

// Double ONLY the session resolver; every module under test stays real.
const CURRENT = { ctx: null };
const contextStub = {
  can: (c, perm) => (typeof perm === "string" ? c.perms.has(perm) : perm.some((p) => c.perms.has(p))),
  getCtx: async () => CURRENT.ctx,
  requireUser: async () => CURRENT.ctx,
  requireSchool: async (perm) => {
    if (perm && !contextStub.can(CURRENT.ctx, perm)) throw new Error("Forbidden");
    return CURRENT.ctx;
  },
  getT: async () => (k) => k,
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "@/lib/context") return contextStub;
  return load.call(this, request, ...rest);
};

const studentPage = (await import("../../src/app/(app)/students/[id]/page.tsx")).default;
const financePage = (await import("../../src/app/(app)/finance/page.tsx")).default;
const balancesPage = (await import("../../src/app/(app)/finance/balances/page.tsx")).default;
const invoicesPage = (await import("../../src/app/(app)/finance/invoices/page.tsx")).default;

let YEAR, TERM, BILLED, NO_MONEY, BURSAR_CTX, HEAD_CTX;

/** What Next's `notFound()` does: throw an error carrying the not-found digest. */
const NOT_FOUND = Symbol("NEXT_NOT_FOUND");
const isNotFound = (e) => {
  const digest = e?.digest ?? "";
  return e?.[NOT_FOUND] === true || (typeof digest === "string" && (digest === "NEXT_NOT_FOUND" || digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;404")));
};

async function ctxFor(userId) {
  // the context the app builds from the session: real roles, real permissions
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    const perms = new Set((await c.query(`select public.my_permissions($1) p`, [SCHOOL])).rows[0].p ?? []);
    const roles = (await c.query(`select public.my_role_keys($1) k`, [SCHOOL])).rows[0].k ?? [];
    await c.query("rollback");
    return {
      userId, schoolId: SCHOOL, roles, perms, lang: "en", isParent: false, platform: false,
      school: { schoolId: SCHOOL, name: "Cycle 20 Request School" },
      settings: { currency: "TZS", dateFormat: "dd/MM/yyyy", timezone: "Africa/Dar_es_Salaam", studentPortalEnabled: false },
    };
  } finally { c.release(); }
}

before(async () => {
  const c0 = await pool.connect();
  await c0.query("begin");
  await c0.query("set local session_replication_role = replica");
  await sweepSchool(c0, SCHOOL);
  await c0.query("commit");
  c0.release();

  await pool.query(`insert into public.schools (id,name,slug,school_type,status) values ($1,'Cycle 20 Request School','s6-c20r','secondary','active')`, [SCHOOL]);
  await pool.query(`insert into public.school_settings (school_id) values ($1)`, [SCHOOL]);

  const mkRole = async (key, perms) => {
    const id = (await pool.query(`insert into public.roles (school_id,key,name) values ($1,$2,$2) returning id`, [SCHOOL, key])).rows[0].id;
    if (perms.length) await pool.query(
      `insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])`,
      [SCHOOL, id, perms]);
    return id;
  };
  const bursarRole = await mkRole("accountant", ["finance.view", "students.view", "finance.record_payment", "finance.manage_fees", "reports.export", "reports.view"]);
  const headRole = await mkRole("headmaster", ["finance.view", "students.view"]);

  for (const [id, email, role] of [[BURSAR, "c20r-bursar@example.invalid", bursarRole], [HEADMASTER, "c20r-head@example.invalid", headRole]]) {
    await pool.query(`insert into auth.users (id,email) values ($1,$2) on conflict do nothing`, [id, email]);
    const mem = (await pool.query(`insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id`, [SCHOOL, id])).rows[0].id;
    await pool.query(`insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)`, [SCHOOL, mem, role]);
  }

  YEAR = (await pool.query(`insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id`, [SCHOOL])).rows[0].id;
  TERM = (await pool.query(`insert into public.terms (school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current) values ($1,$2,'T1',1,'2026-01-01','2026-06-30',true) returning id`, [SCHOOL, YEAR])).rows[0].id;
  const klass = (await pool.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form 1','secondary',1) returning id`, [SCHOOL])).rows[0].id;

  const mkStudent = async (first, no) => (await pool.query(
    `insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number)
     values ($1,$2,'Pupil','female','2011-01-01','active',$3) returning id`, [SCHOOL, first, no])).rows[0].id;
  BILLED = await mkStudent("Billed", "C20R-1");
  NO_MONEY = await mkStudent("NoMoney", "C20R-2");
  for (const st of [BILLED, NO_MONEY])
    await pool.query(`insert into public.student_enrollments (school_id,student_id,academic_year_id,class_id) values ($1,$2,$3,$4)`, [SCHOOL, st, YEAR, klass]);
  await pool.query(
    `insert into public.invoices (school_id,invoice_number,student_id,academic_year_id,term_id,currency,issued_on,status,total_amount)
     values ($1,'C20R-INV-1',$2,$3,$4,'TZS',current_date,'issued',90000)`, [SCHOOL, BILLED, YEAR, TERM]);

  BURSAR_CTX = await ctxFor(BURSAR);
  HEAD_CTX = await ctxFor(HEADMASTER);
});

after(async () => {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local session_replication_role = replica");
  await sweepSchool(c, SCHOOL);
  await c.query("commit");
  c.release();
  await pool.end();
});

/** Every string in a rendered React tree, without serialising it (circular). */
function collect(node, out = [], seen = new Set()) {
  if (node == null || seen.has(node)) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (typeof node !== "object") return out;
  seen.add(node);
  if (Array.isArray(node)) { for (const child of node) collect(child, out, seen); return out; }
  const props = node.props ?? {};
  for (const key of Object.keys(props)) {
    if (key === "children") continue;
    if (typeof props[key] === "string" || typeof props[key] === "number") out.push(String(props[key]));
  }
  collect(props.children, out, seen);
  return out;
}

const render = async (ctx, params = {}) => {
  CURRENT.ctx = ctx;
  const searchParams = Promise.resolve(params);
  return studentPage({ params: Promise.resolve({ id: params.id }), searchParams });
};

const callPage = async (module, ctx, params = {}) => {
  CURRENT.ctx = ctx;
  return module({ params: Promise.resolve(params), searchParams: Promise.resolve(params) });
};

test("S6C20R-1 the bursar opening a pupil with no financial record gets a 404", async () => {
  // THE assertion the owner asked for, driven through the real page module.
  let thrown = null;
  try {
    await render(BURSAR_CTX, { id: NO_MONEY });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "the pupil profile must not render for a bursar when the pupil has no financial record");
  assert.ok(isNotFound(thrown),
    `expected next/navigation notFound() (a 404), got ${thrown?.name ?? "a thrown value"}: ${thrown?.message ?? thrown}`);

  // ...and the pupil is genuinely there, so this is not a fixture that failed.
  const row = await pool.query(`select count(*)::int n from public.students where school_id = $1 and id = $2`, [SCHOOL, NO_MONEY]);
  assert.equal(row.rows[0].n, 1, "the hidden pupil must exist for this test to mean anything");
});

test("S6C20R-2 the bursar still opens the pupil they are billing", async () => {
  // A rendered element tree is not JSON (React elements are circular), so the
  // assertion is on the rendered output: the profile header names the pupil. The
  // tree is walked for strings only.
  const view = await render(BURSAR_CTX, { id: BILLED });
  assert.ok(view, "the profile of a billed pupil must render");
  const strings = collect(view);
  assert.ok(strings.some((x) => x.includes("Billed")),
    "the profile must name the pupil the bursar opened");
  assert.ok(strings.some((x) => x.includes("C20R-1")),
    "the profile must show the admission number of the pupil the bursar opened");
});

test("S6C20R-3 the headmaster opens both, because leadership answers for the school", async () => {
  const empty = await render(HEAD_CTX, { id: NO_MONEY });
  const billed = await render(HEAD_CTX, { id: BILLED });
  assert.ok(empty && billed, "a headmaster must still open every pupil");
});

test("S6C20R-4 the three finance screens still render for the bursar, with names", async () => {
  // The owner's sweep, at the request. A page that renders is not enough — the
  // invoice list and the balances list both `join public.students`, and a blank
  // payer name is exactly how a narrowed pupil scope breaks a finance screen.
  const overview = await callPage(financePage, BURSAR_CTX);
  const invoices = await callPage(invoicesPage, BURSAR_CTX, {});
  const balances = await callPage(balancesPage, BURSAR_CTX, {});
  for (const [name, view] of [["finance overview", overview], ["invoices", invoices], ["balances", balances]]) {
    assert.ok(view, `${name} must render for the bursar`);
  }
  // the debtor row the balances page renders must carry a pupil name
  const names = collect(balances);
  assert.ok(names.some((x) => x.includes("Billed")),
    "the balances page must name the pupil the bursar is billing, not render a blank payer");
  assert.ok(collect(invoices).some((x) => x.includes("C20R-INV-1")),
    "the invoice list must show the invoice number");
});
