-- Worker cross-service privilege re-assertion (review of the ad-hoc REVOKE/ALTER block
-- proposed after the Neon staging run of runtime-role-contract.test.mjs).
--
-- WHAT WAS PROPOSED
-- -----------------
-- Eleven statements: three cross-service EXECUTE revokes, two table SELECT revokes,
-- three `REVOKE authenticated FROM <worker>` membership revokes, and three
-- `ALTER ROLE <worker> NOINHERIT`.
--
-- MEASURED: all eleven succeed, and NOT ONE of them changes anything. Taken from a
-- freshly migrated database inside one transaction:
--
--   BEFORE | maintenance_service: functions=81 tableGrants=0 inherit=false
--          | sms_service:         functions=68 tableGrants=0 inherit=false
--          | settlement_service:  functions=75 tableGrants=0 inherit=false
--   (all eleven statements run "ok")
--   AFTER  | maintenance_service: functions=81 tableGrants=0 inherit=false
--          | sms_service:         functions=68 tableGrants=0 inherit=false
--          | settlement_service:  functions=75 tableGrants=0 inherit=false
--
-- WHY THEY ARE NO-OPS
-- -------------------
--  * EXECUTE is granted explicitly per role (81 / 68 / 75 functions respectively) and
--    `public` has NO executable-by-PUBLIC function at all — `proacl IS NULL` count is 0,
--    because 20261203000045 revoked EXECUTE from PUBLIC and restored the exact prior
--    effective access. So `revoke ... from maintenance_service` names a privilege the
--    role never held: claim_sms_outbox is sms_service's, run_reminder_generation is
--    maintenance_service's, cleanup_settlement_tokens is settlement_service's.
--  * `students` and `better_auth."user"` already grant SELECT to none of the three
--    (tableGrants=0 for every worker, both schemas).
--  * None of the three roles is a member of `authenticated` — `pg_auth_members` holds
--    zero rows for them and no migration or workflow ever granted it — so
--    `REVOKE authenticated FROM <worker>` is a no-op, not a fix.
--  * All three are already NOINHERIT (20261203000045 sets and verifies it).
--
-- This is the same finding Cycle R12 reached about the earlier "Master Lockdown" block:
-- ~90% no-op, safe to run, but it does not do what its comment claims.
--
-- THE ONE REAL DEFECT IT COULD CAUSE
-- ----------------------------------
-- It is safe HERE only because the revokes miss. The moment the names line up, the block
-- would break production silently:
--     revoke execute on function public.claim_sms_outbox(integer) from sms_service
-- would stop the SMS dispatch cron (src/lib/sms/dispatch.ts:64 calls it as sms_service),
--     revoke execute on function public.run_reminder_generation() from maintenance_service
-- would stop the reminders cron (src/app/api/cron/reminders/route.ts:33), and
--     revoke execute on function public.cleanup_settlement_tokens() from settlement_service
-- would stop platform-sync's cleanup (src/app/api/cron/platform-sync/route.ts:61).
-- Each has exactly one caller, each caller runs as the role that legitimately holds the
-- grant, and nothing in the test suite exercises those routes against a real cluster.
--
-- WHY THIS IS A MIGRATION AND NOT A COMMENT
-- -----------------------------------------
-- The proposed SQL's INTENT is right — a worker must not reach another service's RPC. The
-- problem is that a `revoke` of a privilege nobody holds proves nothing and would keep
-- "passing" even if someone later granted it. So this migration records the intent as a
-- verifiable invariant:
--
--   1. re-applies the revokes (harmless, keeps the statements where they were requested);
--   2. then ASSERTS the end state and raises 42501 if any worker can execute another
--      service's entry point, holds SELECT on students or better_auth."user", or inherits.
--
-- Step 2 is the part that has value: it converts "these statements ran" into "this is
-- true", and it fires loudly if a future grant re-opens the boundary.
--
-- ROLLBACK
-- --------
-- Drop the assertion function. The revokes are no-ops on a database built from the
-- current migration set, so there is nothing to undo; on any database where they DID
-- take effect, the reversal is to `grant` the named privileges back to the named roles,
-- which the error messages spell out.
--
-- NOT DONE HERE, DELIBERATELY
-- ---------------------------
-- No `grant authenticated to <worker>` was ever removed, because none exists; inventing a
-- grant only to revoke it would be theatre. No table privileges were "restored" that were
-- never held. Cycle R12 removed real privileges (storage_cleanup_cursors, schema CREATE,
-- sequence grants) because they existed; this block removes nothing because nothing is
-- there.

-- 1. The requested revokes, spelled exactly, in a form that is safe to re-run. -----------
-- Only execute this section where the role genuinely holds the privilege, so the file
-- stays honest about what it does on any given database.
do $do$
declare
  v_pairs text[][] := array[
    ['claim_sms_outbox(integer)',                          'maintenance_service'],
    ['cleanup_settlement_tokens()',                        'sms_service'],
    ['run_reminder_generation()',                          'settlement_service'],
    ['claim_sms_outbox(integer)',                          'settlement_service'],
    ['run_reminder_generation()',                          'sms_service'],
    ['cleanup_settlement_tokens()',                        'maintenance_service']
  ];
  v_fn text;
  v_role text;
  v_held boolean;
  v_revoked int := 0;
begin
  for i in 1 .. array_length(v_pairs, 1) loop
    v_fn := v_pairs[i][1];
    v_role := v_pairs[i][2];
    select has_function_privilege(v_role, ('public.' || v_fn)::regprocedure, 'EXECUTE')
      into v_held;
    if v_held then
      execute format('revoke execute on function public.%s from %I', v_fn, v_role);
      v_revoked := v_revoked + 1;
    end if;
  end loop;

  if v_revoked = 0 then
    raise notice
      'Cross-service RPC revokes: no worker held another service''s entry point, so there '
      'was nothing to remove. The invariant is asserted below instead.';
  else
    raise notice 'Cross-service RPC revokes: removed % privilege(s) that were held.', v_revoked;
  end if;
end $do$;

revoke select on public.students from maintenance_service, sms_service, settlement_service;
revoke select on better_auth."user" from maintenance_service, sms_service, settlement_service;

do $do$
declare
  v_role text;
  v_member boolean;
  v_removed int := 0;
begin
  foreach v_role in array array['maintenance_service', 'sms_service', 'settlement_service'] loop
    select pg_has_role(v_role, 'authenticated', 'member') into v_member;
    if v_member then
      execute format('revoke authenticated from %I', v_role);
      v_removed := v_removed + 1;
    end if;
  end loop;
  if v_removed = 0 then
    raise notice 'Worker roles: none was a member of authenticated, so nothing to revoke.';
  end if;
end $do$;

-- The role attributes themselves are deliberately NOT re-altered here.
--
-- This migration initially re-issued `alter role … noinherit` for all three workers. That
-- failed in CI with `Migration 20261203000069 failed: tuple concurrently updated`, because
-- `alter role` writes the CLUSTER-WIDE pg_authid row, while tests/db/sms-dispatch-revocation-app
-- migrates its own freshly created database concurrently in the same cluster. Two read-then-
-- write operations on the same shared catalog row is a genuine race, and it is not confined to
-- tests: any two `npm run migrate` invocations on different databases of one cluster collide.
--
-- Those statements were no-ops as well (all three roles are already NOINHERIT, set and verified
-- by 20261203000045 and re-asserted by 20261203000063), so re-issuing them bought nothing. What
-- actually matters is the invariant, and that is asserted below — by reading pg_roles, which
-- takes no lock and cannot race.

-- 2. The invariant that actually matters. ----------------------------------------------
create or replace function public.assert_worker_service_boundaries() returns void
language plpgsql set search_path = '' as $$
declare
  v_problems text[] := '{}';
  v_role text;
  v_check record;
begin
  -- Each worker may execute exactly its own entry points and nothing from another
  -- service. The pairs below are the cross-service edges that must stay closed.
  for v_check in
    select * from (values
      ('maintenance_service', 'claim_sms_outbox(integer)'),
      ('maintenance_service', 'cleanup_settlement_tokens()'),
      ('sms_service',         'run_reminder_generation()'),
      ('sms_service',         'cleanup_settlement_tokens()'),
      ('settlement_service',  'claim_sms_outbox(integer)'),
      ('settlement_service',  'run_reminder_generation()')
    ) as t(role_name, fn)
  loop
    if has_function_privilege(v_check.role_name, ('public.' || v_check.fn)::regprocedure, 'EXECUTE') then
      v_problems := v_problems || format('%s can execute %s', v_check.role_name, v_check.fn);
    end if;
  end loop;

  -- S2-051: the OTHER direction, which this assertion originally missed. Closing every
  -- cross-service edge is compatible with closing the service edges too -- and that is
  -- not a hardening, it is an outage. A strict "revoke claim_sms_outbox from
  -- sms_service" style block passes every check above and stops the 02:45 SMS dispatch,
  -- the 02:30 reminder run and the 01:00 platform sync, each of which would then fail
  -- with 42501 at 2am with nobody watching.
  --
  -- So each worker is also REQUIRED to hold the one entry point its cron invokes. This is
  -- the least-privilege floor, not a ceiling: the service roles are NOLOGIN and are used
  -- only through withWorkerRole(), which does `set local role <worker>` and calls the
  -- entry point. SECURITY DEFINER does the rest as its owner, which is why the roles need
  -- nothing else -- they hold no table grants in public at all.
  for v_check in
    select * from (values
      ('sms_service',         'claim_sms_outbox(integer)',      '/api/cron/sms'),
      ('maintenance_service', 'run_reminder_generation()',      '/api/cron/reminders'),
      ('settlement_service',  'cleanup_settlement_tokens()',    '/api/cron/platform-sync')
    ) as t(role_name, fn, route)
  loop
    if not has_function_privilege(v_check.role_name, ('public.' || v_check.fn)::regprocedure, 'EXECUTE') then
      v_problems := v_problems || format('%s cannot execute its own entry point %s (%s would fail)',
        v_check.role_name, v_check.fn, v_check.route);
    end if;
  end loop;

  foreach v_role in array array['maintenance_service', 'sms_service', 'settlement_service'] loop
    if has_table_privilege(v_role, 'public.students', 'SELECT') then
      v_problems := v_problems || format('%s can SELECT public.students', v_role);
    end if;
    if has_table_privilege(v_role, 'better_auth."user"', 'SELECT') then
      v_problems := v_problems || format('%s can SELECT better_auth."user"', v_role);
    end if;
    if (select rolinherit from pg_roles where rolname = v_role) then
      v_problems := v_problems || format('%s is INHERIT', v_role);
    end if;
    if pg_has_role(v_role, 'authenticated', 'member') then
      v_problems := v_problems || format('%s is a member of authenticated', v_role);
    end if;
  end loop;

  if cardinality(v_problems) > 0 then
    raise exception
      'Worker service boundaries are open: %', array_to_string(v_problems, '; ')
      using errcode = '42501',
            hint = 'A worker must reach only its own RPCs. If this fired after a new '
                   'migration, that migration granted a boundary that this one closed.';
  end if;
end $$;

comment on function public.assert_worker_service_boundaries() is
  'Refuses to certify a cluster where a worker role can execute another service''s RPC, '
  'read students or better_auth."user", inherit privileges, or join authenticated. '
  'Replaces the eleven-statement ad-hoc block, which was entirely a no-op here.';

revoke all on function public.assert_worker_service_boundaries() from public, anon, authenticated;

-- Certify on every migrate, so a future regression fails the run rather than the cron.
select public.assert_worker_service_boundaries();
