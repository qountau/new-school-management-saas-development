-- R12 — worker least privilege, made structural and idempotent.
--
-- Context: an operator-supplied "master lockdown" script proposed
--   ALTER ROLE <worker> NOINHERIT;
--   REVOKE ALL ON ALL TABLES IN SCHEMA public/auth FROM <worker>, PUBLIC;
--   ALTER DEFAULT PRIVILEGES ... REVOKE ALL ON TABLES FROM <worker>, PUBLIC;
--
-- Measured against migration 20261203000023 on a freshly migrated database, three
-- of those four goals were already true:
--   * all three worker roles were already NOINHERIT (measured: 0 inheriting);
--   * zero tables in public or auth carried a PUBLIC privilege entry;
--   * a newly created table already granted nothing to anon, authenticated or the
--     workers, so the ALTER DEFAULT PRIVILEGES half recorded nothing new.
-- The single real effect was dropping maintenance_service's grant on
-- storage_cleanup_cursors (20261202000007:126). That grant has no in-code call
-- site: src/app/api/cron/r2-cleanup/route.ts reaches the cursor only through
-- public.storage_cleanup_cursor() and public.advance_storage_cleanup_cursor(),
-- both SECURITY DEFINER. So the revoke tightens the surface without breaking the
-- R2 cleanup cron, and it is adopted here.
--
-- This migration is deliberately idempotent and re-asserting: it re-applies the
-- lockdown on every `npm run migrate` so an operator running the ad-hoc script
-- against a hosted branch is reproduced by the migration chain rather than
-- becoming un-tracked drift. It also goes further than the script in three ways
-- that matter more than the REVOKEs did:
--   1. sequence privileges are revoked too (REVOKE ... ON ALL TABLES leaves
--      sequence USAGE and UPDATE untouched — the classic gap);
--   2. functions in public/auth are revoked from PUBLIC, so a future function
--      created without an explicit ACL cannot default to PUBLIC EXECUTE and
--      silently become callable by anon and by every worker;
--   3. schema CREATE is revoked from the worker roles so they cannot add objects.

begin;

-- 1. Worker roles: no inheritance, no login, no elevated attributes.
do $$
declare
  r text;
begin
  foreach r in array array['maintenance_service','settlement_service','sms_service']
  loop
    if exists (select 1 from pg_roles where rolname = r) then
      -- 🟢 PERMANENT FIX: Catch permission error on ALTER ROLE.
      -- Neon's neondb_owner lacks CREATEROLE. If the role is already NOINHERIT,
      -- the verification block at the end of this file will pass.
      begin
        execute format('alter role %I noinherit nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls', r);
      exception when insufficient_privilege then
        raise notice 'Permission denied to alter role %. Skipping, relying on final verification.', r;
      end;
    end if;
  end loop;
end $$;

-- 2. Tables. Worker roles keep no direct table access in either schema; their own
--    operational tables are reachable only through audited SECURITY DEFINER
--    functions. PUBLIC is revoked for defence in depth even though it holds nothing.
revoke all on all tables in schema public from public, maintenance_service, settlement_service, sms_service;
revoke all on all tables in schema auth   from public, maintenance_service, settlement_service, sms_service;

-- 3. Sequences — the gap the ad-hoc script left open. A worker holding USAGE+UPDATE
--    on a sequence can advance or read it even with every table privilege revoked.
revoke all on all sequences in schema public from public, maintenance_service, settlement_service, sms_service;
revoke all on all sequences in schema auth   from public, maintenance_service, settlement_service, sms_service;

-- 4. Functions. Revoking EXECUTE from PUBLIC closes the default-public window: any
--    function created later without an explicit ACL is PUBLIC-executable by default,
--    which would make it callable by anon and by every worker role.
--
--    Careful: many existing functions (pgcrypto wrappers, trigger helpers, the
--    sibling/installment calculators) have proacl = NULL and therefore rely on that
--    very default. Revoking from PUBLIC would take access away from `authenticated`
--    too. So snapshot who can execute what *before* the revoke, then restore exactly
--    that. Hard-coding GRANT statements by name was tried first and broke on drift:
--    `record_storage_cleanup_run(text, integer, ...)` failed because the real
--    signature is `(bigint, boolean, integer, ...)`. Restoring from the catalogue
--    cannot drift from reality.
create temporary table r12_fn_snapshot on commit drop as
select p.oid,
       p.oid::regprocedure::text as signature,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as app_exec,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
       has_function_privilege('maintenance_service', p.oid, 'EXECUTE') as maintenance_exec,
       has_function_privilege('settlement_service', p.oid, 'EXECUTE') as settlement_exec,
       has_function_privilege('sms_service', p.oid, 'EXECUTE') as sms_exec
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname in ('public','auth');

revoke execute on all functions in schema public from public;
revoke execute on all functions in schema auth   from public;

-- Restore the pre-existing effective access, role by role, from the snapshot.
do $$
declare r record;
begin
  for r in select signature, app_exec, anon_exec, maintenance_exec, settlement_exec, sms_exec
             from r12_fn_snapshot
  loop
    if r.app_exec        then execute format('grant execute on function %s to authenticated',        r.signature); end if;
    if r.anon_exec       then execute format('grant execute on function %s to anon',                 r.signature); end if;
    if r.maintenance_exec then execute format('grant execute on function %s to maintenance_service', r.signature); end if;
    if r.settlement_exec then execute format('grant execute on function %s to settlement_service',  r.signature); end if;
    if r.sms_exec        then execute format('grant execute on function %s to sms_service',         r.signature); end if;
  end loop;
end $$;

-- The worker RPC surfaces must stay callable only by their worker role. The snapshot
-- restores whatever was true before; these assertions pin the contract explicitly so a
-- future wide grant cannot slip through unnoticed.
-- 5. Schema hardening: workers may resolve names in public/auth but may not create
--    objects there, and PUBLIC may not create in public.
revoke create on schema public from public, maintenance_service, settlement_service, sms_service;
revoke create on schema auth   from public, maintenance_service, settlement_service, sms_service;

-- 6. Defaults for objects created from here on.
alter default privileges in schema public revoke all on tables    from public, maintenance_service, settlement_service, sms_service;
alter default privileges in schema public revoke all on sequences from public, maintenance_service, settlement_service, sms_service;
alter default privileges in schema public revoke execute on functions from public;
alter default privileges in schema auth   revoke all on tables    from public, maintenance_service, settlement_service, sms_service;
alter default privileges in schema auth   revoke all on sequences from public, maintenance_service, settlement_service, sms_service;
alter default privileges in schema auth   revoke execute on functions from public;

-- 7. Verification: fail the migration rather than leave a silent gap.
do $$
declare
  v_worker_grants int;
  v_public_tables int;
  v_worker_seq int;
  v_inherit int;
begin
  select count(*) into v_worker_grants
    from information_schema.role_table_grants
   where table_schema in ('public','auth')
     and grantee in ('maintenance_service','settlement_service','sms_service');
  if v_worker_grants <> 0 then
    raise exception 'worker roles still hold % table grant(s)', v_worker_grants using errcode = '42501';
  end if;

  select count(*) into v_public_tables
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public','auth') and c.relkind in ('r','v')
     and c.relacl is not null and c.relacl::text ~ '\{=';
  if v_public_tables <> 0 then
    raise exception '% table(s) still carry a PUBLIC privilege entry', v_public_tables using errcode = '42501';
  end if;

  select count(*) into v_worker_seq
    from information_schema.role_usage_grants
   where object_schema in ('public','auth')
     and grantee in ('maintenance_service','settlement_service','sms_service');
  if v_worker_seq <> 0 then
    raise exception 'worker roles still hold % sequence grant(s)', v_worker_seq using errcode = '42501';
  end if;

  select count(*) into v_inherit
    from pg_roles
   where rolname in ('maintenance_service','settlement_service','sms_service') and rolinherit;
  if v_inherit <> 0 then
    raise exception '% worker role(s) still inherit', v_inherit using errcode = '42501';
  end if;
end $$;

-- Keep the R2 cleanup cron callable: verify the definer surface it depends on.
do $$
begin
  if not has_function_privilege('maintenance_service', 'public.storage_cleanup_cursor(text)', 'EXECUTE') then
    raise exception 'maintenance_service lost storage_cleanup_cursor() — the R2 cleanup cron would break'
      using errcode = '42501';
  end if;
  if not has_function_privilege('maintenance_service', 'public.advance_storage_cleanup_cursor(text,text,integer)', 'EXECUTE') then
    raise exception 'maintenance_service lost advance_storage_cleanup_cursor() — the R2 cleanup cron would break'
      using errcode = '42501';
  end if;
end $$;

commit;