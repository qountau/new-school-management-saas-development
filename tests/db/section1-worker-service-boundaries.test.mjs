// SECTION 1 — worker least privilege. Cross-service boundaries must be ASSERTED, not
// merely revoked.
//
// WHY THIS FILE EXISTS
// --------------------
// After a successful Neon staging run of runtime-role-contract.test.mjs, an eleven-statement
// block was proposed to close cross-service grants. Measured on a freshly migrated
// database, ALL ELEVEN statements succeed and NONE of them changes anything:
//
//   BEFORE | maintenance_service: functions=81 tableGrants=0 inherit=false
//          | sms_service:         functions=68 tableGrants=0 inherit=false
//          | settlement_service:  functions=75 tableGrants=0 inherit=false
//   AFTER  | identical on every column
//
// Reason: EXECUTE is granted explicitly per role and no public function is
// PUBLIC-executable (proacl IS NULL count is 0, because 20261203000045 revoked EXECUTE
// from PUBLIC and restored the exact prior access). The cross-service revokes therefore
// name privileges the roles never held. None of the three is a member of `authenticated`
// either, so those three REVOKEs are equally vacuous, and all three roles are already
// NOINHERIT.
//
// A revoke of something nobody holds proves nothing — it would keep "passing" even if a
// later migration granted the privilege. So 20261203000069 records the INTENT as a
// verifiable invariant instead: public.assert_worker_service_boundaries() raises 42501 if
// any boundary is open, and `npm run migrate` calls it.
//
// These tests pin both halves: the invariant holds today, and it genuinely bites.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const WORKERS = ["maintenance_service", "sms_service", "settlement_service"];

// Each worker's own entry point. The role named here is the one that legitimately holds
// the grant, and the one its cron route runs as.
const OWN = {
  claim_sms_outbox: "sms_service",
  run_reminder_generation: "maintenance_service",
  cleanup_settlement_tokens: "settlement_service",
};

const root = (t, p = []) => c.query(t, p);

async function attempt(fn) {
  await root("savepoint a");
  try {
    const r = await fn();
    await root("release savepoint a");
    return { ok: true, r };
  } catch (e) {
    await root("rollback to savepoint a");
    return { ok: false, e };
  }
}

before(async () => {
  await c.connect();
  await c.query("begin");
});

after(async () => {
  await c.query("rollback");
  await c.end();
});

describe("worker cross-service boundaries are asserted", () => {
  test("a freshly migrated database certifies", async () => {
    const r = await attempt(() => root("select public.assert_worker_service_boundaries()"));
    assert.equal(r.ok, true, `boundaries must be closed on a clean build: ${r.e?.message ?? ""}`);
  });

  test("each worker holds exactly its own entry point and no other service's", async () => {
    // Read the ACL rather than asking has_function_privilege with a parameterised
    // function name: PostgreSQL cannot parse an untyped placeholder inside that cast.
    // aclexplode gives the same answer directly from the catalogue.
    const rows = (await root(
      `select p.proname, r.rolname as grantee
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         cross join lateral aclexplode(p.proacl) a
         join pg_roles r on r.oid = a.grantee
        where n.nspname = 'public'
          and p.proname = any($1)
          and a.privilege_type = 'EXECUTE'
          and r.rolname = any($2)
        order by p.proname, r.rolname`, [Object.keys(OWN), WORKERS])).rows;
    const grants = {};
    for (const row of rows) (grants[row.proname] ??= []).push(row.grantee);
    for (const [fn, owner] of Object.entries(OWN)) {
      assert.deepEqual(grants[fn] ?? [], [owner],
        `${fn} must be executable by ${owner} and by no other worker`);
    }
  });

  test("no worker can read students or better_auth.user", async () => {
    for (const w of WORKERS) {
      assert.equal((await root("select has_table_privilege($1,'public.students','SELECT') p", [w])).rows[0].p,
        false, `${w} must not read public.students directly`);
      assert.equal((await root(`select has_table_privilege($1,'better_auth."user"','SELECT') p`, [w])).rows[0].p,
        false, `${w} must not read better_auth."user" directly`);
    }
  });

  test("no worker inherits privileges or is a member of authenticated", async () => {
    for (const w of WORKERS) {
      assert.equal((await root("select rolinherit from pg_roles where rolname = $1", [w])).rows[0].rolinherit,
        false, `${w} must be NOINHERIT`);
      assert.equal((await root("select pg_has_role($1,'authenticated','member') m", [w])).rows[0].m,
        false, `${w} must not be a member of authenticated`);
    }
  });

  test("the assertion BITES: opening one boundary makes it raise", async () => {
    // Without this, the invariant would be indistinguishable from a comment. The gradient
    // here is small and reverted immediately, inside the suite's transaction.
    const r = await attempt(async () => {
      await root("grant execute on function public.run_reminder_generation() to sms_service");
      return root("select public.assert_worker_service_boundaries()");
    });
    assert.equal(r.ok, false, "a cross-service grant must be refused");
    assert.equal(r.e.code, "42501");
    assert.match(r.e.message, /sms_service can execute run_reminder_generation/);
  });

  test("the assertion BITES for a table read as well", async () => {
    const r = await attempt(async () => {
      await root("grant select on public.students to settlement_service");
      return root("select public.assert_worker_service_boundaries()");
    });
    assert.equal(r.ok, false);
    assert.match(r.e.message, /settlement_service can SELECT public\.students/);
  });

  test("the assertion BITES for an inherited membership", async () => {
    const r = await attempt(async () => {
      await root("grant authenticated to maintenance_service");
      return root("select public.assert_worker_service_boundaries()");
    });
    assert.equal(r.ok, false);
    // The grant above also makes it INHERIT-relevant; either finding is a correct refusal.
    assert.match(r.e.message, /maintenance_service/);
  });

  test("the fix point is reachable: revoking re-closes the boundary", async () => {
    // Proves the message is actionable and the migration's own revokes are sufficient.
    await root("grant execute on function public.run_reminder_generation() to sms_service");
    await root("savepoint fix");
    try {
      await root("revoke execute on function public.run_reminder_generation() from sms_service");
      const r = await attempt(() => root("select public.assert_worker_service_boundaries()"));
      assert.equal(r.ok, true, "revoking the offending grant must restore certification");
    } finally {
      await root("rollback to savepoint fix");
    }
  });
});
