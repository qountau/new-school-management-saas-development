/**
 * Section 4 — mandatory check D (exports) and regression scenario 8.
 *
 * The audit trail must record exports that actually happened, for a caller entitled to run
 * that export. MEASURED BEFORE: log_export accepted any well-shaped kind
 * (`log_export(school,'made_up_kind')` succeeded) and authorised on
 * `reports.export OR finance.view`, so the trail could hold entries no export produced and,
 * for a finance-only caller, entries for a student export they may not run.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);
const root = new pg.Client({ connectionString: DB });
let tenant;
const q = (sql, p) => root.query(sql, p);

async function as(user, sql, params = []) {
  await tenant.query("begin");
  try {
    await tenant.query("set local role authenticated");
    await tenant.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const r = await tenant.query(sql, params);
    await tenant.query("commit");
    return r;
  } catch (e) {
    await tenant.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await tenant.query("reset role").catch(() => undefined);
    await tenant.query("select set_config('request.jwt.claim.sub','',true)").catch(() => undefined);
  }
}

const U = {};
let A;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const name of ["platform", "owner", "accountant", "teacher"]) {
    U[name] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `s4x-${name}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `S4X ${tag}`, `s4x-${tag}`, "primary"])).rows[0].s;
  const role = async (key) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, key])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `s4x-accountant.${tag}@s4.test.local`, await role("accountant")]);
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `s4x-teacher.${tag}@s4.test.local`, await role("teacher")]);
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const tryLog = async (user, kind) => {
  try {
    await as(user, "select public.log_export($1,$2)", [A, kind]);
    return "accepted";
  } catch (e) {
    return `refused:${e.code ?? "error"}`;
  }
};

test("D1 a real export is recorded, and the record names the export", async () => {
  assert.equal(await tryLog(U.owner, "students"), "accepted");
  const row = (await q(
    "select count(*)::int n from public.audit_logs where school_id=$1 and action='export.csv' and entity_id='students'", [A])).rows[0];
  assert.ok(row.n >= 1, "a permitted export was not written to the audit trail");
});

test("D2 a kind that is not a real export cannot be written to the trail", async () => {
  for (const bogus of ["made_up_kind", "studentz", "students_", "notanexport"]) {
    const result = await tryLog(U.owner, bogus);
    assert.equal(result, "refused:22023", `the audit trail accepted the non-existent export kind ${bogus}`);
  }
  const polluted = (await q(
    "select count(*)::int n from public.audit_logs where school_id=$1 and action='export.csv' and entity_id not in ('students','invoices','payments','balances')", [A])).rows[0];
  assert.equal(polluted.n, 0, "the trail contains an export kind that does not exist");
});

test("D3 each export kind needs the permission that export itself requires", async () => {
  // Measured role matrix: the accountant DOES hold reports.export, students.view and
  // finance.view, so all real exports are legitimately available to them. The teacher holds
  // no export permission at all. Building the expectation from the database rather than from
  // my assumption is the point: an earlier version of this test asserted the accountant was
  // refused and failed against the real catalogue.
  const holds = async (user, perm) =>
    (await as(user, "select public.has_permission($1,$2) v", [A, perm])).rows[0].v;
  for (const [user, label] of [[U.accountant, "accountant"], [U.teacher, "teacher"]]) {
    for (const [kind, perm] of [["students", "students.view"], ["invoices", "finance.view"], ["payments", "finance.view"], ["balances", "finance.view"]]) {
      const allowed = (await holds(user, "reports.export")) && (await holds(user, perm));
      const result = await tryLog(user, kind);
      assert.equal(result, allowed ? "accepted" : "refused:42501",
        `${label} / ${kind}: expected ${allowed ? "accepted" : "refused"}, got ${result}`);
    }
  }
  // The teacher specifically: no reports.export, so no export kind at all.
  assert.equal(await tryLog(U.teacher, "students"), "refused:42501");
  assert.equal(await tryLog(U.teacher, "invoices"), "refused:42501");
});

test("D4 the kind-to-permission map matches the export route, not a second copy of the rule", async () => {
  const map = (await q(
    "select k, public.export_kind_permission(k) p from unnest(array['students','invoices','payments','balances','nope']) k")).rows;
  const byKind = Object.fromEntries(map.map((r) => [r.k, r.p]));
  assert.deepEqual(byKind.students, ["students.view"]);
  for (const kind of ["invoices", "payments", "balances"]) assert.deepEqual(byKind[kind], ["finance.view"]);
  assert.equal(byKind.nope, null, "an unknown kind must not resolve to a permission");
});
