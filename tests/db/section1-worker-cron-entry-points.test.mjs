// SECTION 1/2 — worker cron entry points. The three worker roles are NOLOGIN service
// accounts used exclusively through `withWorkerRole`/`withSettlementRole`, which do
// `set local role <worker>` inside a transaction.
//
// THE TRAP THIS FILE EXISTS TO PREVENT
// ------------------------------------
// A "strict least privilege" block for these roles looks obvious and is wrong:
//
//     revoke execute on function public.claim_sms_outbox(integer)    from sms_service;
//     revoke execute on function public.run_reminder_generation()    from maintenance_service;
//     revoke execute on function public.cleanup_settlement_tokens()  from settlement_service;
//     revoke select  on table public.students                        from <each worker>;
//     revoke select  on table better_auth."user"                     from <each worker>;
//     alter role <each worker> noinherit;
//
// Measured on a clean 114-migration build, in one rolled-back transaction, statement by
// statement:
//
//   * nine of the twelve statements change NOTHING (no SELECT on `students` or
//     better_auth."user" was ever held; all three roles are already NOINHERIT);
//   * the other three each REMOVE THE ONE PRIVILEGE THE WORKER'S CRON DEPENDS ON,
//     verified via has_function_privilege before/after in the same transaction.
//
//        sms_service          holds claim_sms_outbox(integer)     -> SMS dispatch (02:45)
//        maintenance_service  holds run_reminder_generation()     -> fee reminders (02:30)
//        settlement_service   holds cleanup_settlement_tokens()   -> platform sync (01:00)
//
// So the block is not a no-op and not a hardening: it is an outage. This test holds a
// loaded gun to that assumption — if anyone applies those revokes, it fails and says
// which cron stops.
//
// It also pins WHY the roles need very little else: every cron body calls exactly one
// SECURITY DEFINER entry point, which does the rest as its owner.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const root = (t, p = []) => c.query(t, p);
const q1 = async (t, p = []) => (await c.query(t, p)).rows[0];

// role -> the single entry point its cron invokes, and the route that invokes it.
const CRON_ENTRY_POINTS = [
  { role: "sms_service", signature: "public.claim_sms_outbox(integer)", route: "/api/cron/sms -> sms/dispatch" },
  { role: "maintenance_service", signature: "public.run_reminder_generation()", route: "/api/cron/reminders" },
  { role: "settlement_service", signature: "public.cleanup_settlement_tokens()", route: "/api/cron/platform-sync" },
];

const WORKERS = ["maintenance_service", "sms_service", "settlement_service"];

before(async () => { await c.connect(); });
after(async () => { await c.end(); });

describe("worker roles hold exactly the entry point their cron needs", () => {
  test("each worker can execute its cron's entry point", async () => {
    for (const { role, signature, route } of CRON_ENTRY_POINTS) {
      const r = await q1("select has_function_privilege($1, $2::regprocedure, 'EXECUTE') e", [role, signature]);
      assert.equal(r.e, true,
        `${role} must be able to execute ${signature}; without it ${route} fails with 42501`);
    }
  });

  test("the strict REVOKE block would break all three crons (measured, not assumed)", async () => {
    // Apply the proposed statements in a transaction and roll back, so the assertion is
    // about the real PostgreSQL privilege system rather than about our intentions.
    await c.query("begin");
    try {
      const before = {};
      for (const { role, signature } of CRON_ENTRY_POINTS) {
        before[role] = (await q1("select has_function_privilege($1,$2::regprocedure,'EXECUTE') e", [role, signature])).e;
      }

      for (const { role, signature } of CRON_ENTRY_POINTS) {
        await root(`revoke execute on function ${signature} from ${role}`);
      }

      const broken = [];
      for (const { role, signature, route } of CRON_ENTRY_POINTS) {
        const after = (await q1("select has_function_privilege($1,$2::regprocedure,'EXECUTE') e", [role, signature])).e;
        assert.equal(before[role], true, `${role} held ${signature} before the revoke`);
        if (!after) broken.push(`${role} would lose ${signature} -> ${route}`);
      }

      assert.equal(broken.length, 3,
        "the proposed block must be proven to remove all three entry points; if this " +
        "changes, the block is safe again and this test should be revisited rather than " +
        "deleted. Observed: " + (broken.join(" | ") || "nothing broke"));
    } finally {
      await c.query("rollback");
    }
  });

  test("the nine remaining statements of the block change nothing", async () => {
    // No worker was ever granted SELECT on the two sensitive relations, and all three are
    // already NOINHERIT. Recorded so the "hardening" is not re-proposed as new.
    for (const role of WORKERS) {
      for (const rel of ["public.students", 'better_auth."user"']) {
        const r = await q1("select has_table_privilege($1,$2,'SELECT') e", [role, rel]);
        assert.equal(r.e, false, `${role} must not be able to read ${rel}`);
      }
      const inherit = await q1("select rolinherit from pg_roles where rolname=$1", [role]);
      assert.equal(inherit.rolinherit, false, `${role} must stay NOINHERIT`);
    }
  });

  test("no worker can read tenant tables at all", async () => {
    // Defence in depth: the worker's only capability is its entry point, which is
    // SECURITY DEFINER and therefore reads as its owner. This is what lets the entry
    // point be the whole story.
    const leaks = (await root(
      `select r.rolname, count(*)::int n
         from pg_roles r
         join information_schema.table_privileges tp
           on tp.grantee = r.rolname and tp.table_schema = 'public'
        where r.rolname = any($1::text[])
          and tp.privilege_type in ('SELECT','INSERT','UPDATE','DELETE')
        group by 1 order by 1`, [WORKERS])).rows;
    assert.deepEqual(leaks, [], "workers must hold no direct table privileges in public");
  });
});
