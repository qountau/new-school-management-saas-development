// Cycle R10 — structural enforcement of two properties that previously only
// existed as facts about today's schema, verified by hand once per audit.
//
// Neither of these is a behaviour test: they fail when a FUTURE migration
// introduces a shadowable definer or a view that could launder RLS. The audit
// found no live defect on either axis at migration 044; these tests exist so the
// next person cannot silently regress it (the same way `guardians_select`
// survived six cycles as the only guardian predicate without an `active` check).
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const q = async (sql, params = []) => (await c.query(sql, params)).rows;

before(async () => { await c.connect(); });
after(async () => { await c.end(); });

describe("R10-01 every SECURITY DEFINER pins its search_path", () => {
  // An unpinned definer that runs as the table owner can be hijacked by a
  // caller-controlled schema search path. At migration 044 all 179 definers pin
  // it (`SET search_path TO ''`), so every reference is schema-qualified.
  test("no definer in public is missing a search_path setting", async () => {
    const bad = await q(`
      select p.proname
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and p.prosecdef
         and not exists (
           select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) x
            where x like 'search_path=%')
       order by 1`);
    assert.deepEqual(bad.map((r) => r.proname), [],
      "every SECURITY DEFINER must pin search_path so its table references cannot be shadowed");
  });

  test("no SECURITY DEFINER is executable by anon", async () => {
    // anon is the unauthenticated role. A definer reachable by it would run with
    // the owner's RLS bypass and no identity at all.
    const bad = await q(`
      select p.proname
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.prosecdef
         and has_function_privilege('anon', p.oid, 'EXECUTE')
       order by 1`);
    assert.deepEqual(bad.map((r) => r.proname), []);
  });

  test("no SECURITY DEFINER carries a PUBLIC grant", async () => {
    // Two distinct ways a definer becomes PUBLIC-executable:
    //   * proacl IS NULL — the built-in default, which grants EXECUTE to PUBLIC;
    //   * an explicit ACL entry whose grantee is empty (`{=X/...}`).
    // Either would be inherited by anon and would silently widen whatever a
    // later migration tries to restrict.
    // NOTE: do not test for the substring '=X/' — `{postgres=X/postgres}` matches
    // it, which made an earlier version of this assertion fail on healthy rows.
    const rows = await q(`
      select p.proname,
             p.proacl is null as default_acl,
             coalesce(p.proacl::text, '') ~ '\{=X/' as explicit_public
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.prosecdef
       order by 1`);
    const bad = rows.filter((r) => r.default_acl || r.explicit_public).map((r) => r.proname);
    assert.deepEqual(bad, [], "a definer must never be executable through PUBLIC");
  });
});

describe("R10-02 every view is security_invoker", () => {
  // A view without security_invoker evaluates its base tables as the VIEW OWNER,
  // which bypasses the caller's RLS entirely — the classic RLS laundering path.
  test("no view in public runs as its owner", async () => {
    const views = await q(`
      select c.relname,
             coalesce((select option_value from pg_options_to_table(c.reloptions)
                        where option_name = 'security_invoker'), 'false') as si
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'v'
       order by 1`);
    assert.ok(views.length > 0, "expected the reporting views to exist");
    const unsafe = views.filter((v) => v.si !== "true").map((v) => v.relname);
    assert.deepEqual(unsafe, [], "a view without security_invoker can bypass the caller's RLS");
  });
});

describe("R10-03 no tenant table is readable by a worker role", () => {
  // Workers are system-wide batch jobs and deliberately hold no per-tenant
  // parameter. If any of them ever gained a tenant-table grant, a compromised
  // worker credential could read every school.
  test("maintenance/settlement/sms roles hold no table grant on a table with school_id", async () => {
    const rows = await q(`
      select g.grantee, g.table_name
        from information_schema.table_privileges g
        join information_schema.columns col
          on col.table_schema = 'public' and col.table_name = g.table_name
         and col.column_name = 'school_id'
       where g.table_schema = 'public'
         and g.grantee in ('maintenance_service', 'settlement_service', 'sms_service')
       order by 1, 2`);
    assert.deepEqual(rows.map((r) => `${r.grantee}:${r.table_name}`), []);
  });

  test("the app role cannot assume any worker role", async () => {
    // Honest membership check: `set_option` without INHERIT still permits an
    // explicit SET ROLE, so the grant must not exist at all for the runtime login.
    const rows = await q(`
      select parent.rolname
        from pg_auth_members m
        join pg_roles member on member.oid = m.member
        join pg_roles parent on parent.oid = m.roleid
       where member.rolname = 'authenticated'`);
    assert.deepEqual(rows.map((r) => r.rolname), [],
      "authenticated must not be a member of any other role");
  });
});
