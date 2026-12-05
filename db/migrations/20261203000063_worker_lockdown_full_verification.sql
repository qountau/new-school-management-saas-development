-- S2-039 — the worker lockdown must verify every attribute it sets.
--
-- WHY THIS EXISTS
-- 20261203000045_worker_least_privilege_lockdown.sql applies all seven role
-- attributes in one statement and then verifies only ONE of them:
--
--   alter role <w> noinherit nologin nosuperuser nocreatedb nocreaterole
--                  noreplication nobypassrls
--   ...
--   -- verify
--   select count(*) into v_inherit from pg_roles
--    where rolname in (...) and rolinherit;      <-- only rolinherit
--
-- Commit aa96877 wrapped that ALTER in `exception when insufficient_privilege then
-- raise notice '... Skipping, relying on final verification.'` because a hosted Neon
-- branch owner lacks CREATEROLE. That reasoning holds only if the final verification
-- covers what the skipped statement would have set. It does not.
--
-- Measured: with a worker role carrying BYPASSRLS and rolinherit already false (which
-- it has been since creation), the migration's verification sees ZERO violations and
-- commits. So on the hosted branch, where the ALTER is skipped on every run by
-- design, a worker role keeping BYPASSRLS — or LOGIN, SUPERUSER, CREATEDB,
-- CREATEROLE or REPLICATION — is never detected. BYPASSRLS makes every row-level
-- security policy in the system inapplicable to that role.
--
-- WHY A NEW MIGRATION AND NOT AN EDIT
-- 20261203000045 has already been applied in existing environments; editing an applied
-- migration is prohibited, and the owner's change to it is preserved exactly as-is.
-- This migration adds the verification that was missing and re-asserts the lockdown by
-- name. It does not rewrite, revert or weaken anything the owner did.
--
-- WHAT IT DOES
--  1. Re-asserts the attributes when the executing role is permitted to (best effort,
--     same tolerance for insufficient_privilege that aa96877 introduced, because a
--     branch owner legitimately may not hold CREATEROLE).
--  2. Verifies ALL SEVEN attributes, and raises if any is wrong. This is the point: the
--     failure is now loud instead of silent, and it fails in the direction of refusing
--     to migrate rather than refusing to lock down.
--
-- ROLLBACK
-- --------
-- Drop the function. Nothing else is created, and no role attribute is changed unless
-- the executing role holds CREATEROLE — in which case the roles end up exactly as
-- 20261203000045 intended. Reverting this migration does not loosen a locked-down
-- cluster, because the lockdown itself lives in 20261203000045.

begin;

-- 1. Best-effort re-assertion. Deliberately tolerant in the same way aa96877 is: a
--    hosted branch owner may lack CREATEROLE. Tolerance here is only acceptable
--    BECAUSE step 2 verifies the outcome.
do $$
declare
  r text;
begin
  foreach r in array array['maintenance_service','settlement_service','sms_service']
  loop
    if exists (select 1 from pg_roles where rolname = r) then
      begin
        execute format('alter role %I noinherit nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls', r);
      exception when insufficient_privilege then
        raise notice 'S2-039: cannot alter role % (insufficient privilege); the verification below still applies.', r;
      end;
    end if;
  end loop;
end $$;

-- 2. The verification that 20261203000045 was missing: all seven attributes.
--    Note this is NOT wrapped in an exception handler. If a worker role carries an
--    elevated attribute and the running role cannot fix it, the migration stops and
--    the operator is told precisely what is wrong and what privilege is needed.
do $$
declare
  r record;
  v_bad text[] := array[]::text[];
begin
  for r in
    select rolname, rolinherit, rolcanlogin, rolsuper, rolbypassrls,
           rolcreatedb, rolcreaterole, rolreplication
      from pg_roles
     where rolname in ('maintenance_service','settlement_service','sms_service')
     order by rolname
  loop
    if r.rolinherit      then v_bad := v_bad || (r.rolname || ': INHERIT');      end if;
    if r.rolcanlogin     then v_bad := v_bad || (r.rolname || ': LOGIN');        end if;
    if r.rolsuper        then v_bad := v_bad || (r.rolname || ': SUPERUSER');    end if;
    if r.rolbypassrls    then v_bad := v_bad || (r.rolname || ': BYPASSRLS');    end if;
    if r.rolcreatedb     then v_bad := v_bad || (r.rolname || ': CREATEDB');     end if;
    if r.rolcreaterole   then v_bad := v_bad || (r.rolname || ': CREATEROLE');   end if;
    if r.rolreplication  then v_bad := v_bad || (r.rolname || ': REPLICATION');  end if;
  end loop;

  if cardinality(v_bad) > 0 then
    raise exception
      'worker role lockdown incomplete: %',
      array_to_string(v_bad, ', ')
      using errcode = '42501',
            hint = 'The running role needs CREATEROLE to fix this, or the attributes must be corrected by the branch owner. A worker role must never hold an elevated attribute; BYPASSRLS defeats every RLS policy.';
  end if;
end $$;

-- 3. A named, revocable check the runtime preflight and any future migration can call
--    without duplicating the list of attributes.
create or replace function public.assert_worker_roles_least_privileged() returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  r record;
  v_bad text[] := array[]::text[];
begin
  for r in
    select rolname, rolinherit, rolcanlogin, rolsuper, rolbypassrls,
           rolcreatedb, rolcreaterole, rolreplication
      from pg_roles
     where rolname in ('maintenance_service','settlement_service','sms_service')
  loop
    if r.rolinherit      then v_bad := v_bad || (r.rolname || ': INHERIT');   end if;
    if r.rolcanlogin     then v_bad := v_bad || (r.rolname || ': LOGIN');     end if;
    if r.rolsuper        then v_bad := v_bad || (r.rolname || ': SUPERUSER'); end if;
    if r.rolbypassrls    then v_bad := v_bad || (r.rolname || ': BYPASSRLS'); end if;
    if r.rolcreatedb     then v_bad := v_bad || (r.rolname || ': CREATEDB');  end if;
    if r.rolcreaterole   then v_bad := v_bad || (r.rolname || ': CREATEROLE');end if;
    if r.rolreplication  then v_bad := v_bad || (r.rolname || ': REPLICATION');end if;
  end loop;
  if cardinality(v_bad) > 0 then
    raise exception 'worker role lockdown incomplete: %', array_to_string(v_bad, ', ') using errcode = '42501';
  end if;
end $$;

revoke all on function public.assert_worker_roles_least_privileged() from public, anon, authenticated;
grant execute on function public.assert_worker_roles_least_privileged() to postgres;

commit;
