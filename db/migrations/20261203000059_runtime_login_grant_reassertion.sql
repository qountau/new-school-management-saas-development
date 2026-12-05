-- Fix the provisioning-order dependency that made CI fail on a fresh cluster.
--
-- THE BUG
-- -------
-- 20261203000049 granted EXECUTE on public.public_gateway_order(text) and
-- public.gateway_order_config(text) to the runtime *login* by DISCOVERING it at
-- migration time:
--
--     select r.rolname from pg_roles r
--      where r.rolcanlogin and not r.rolsuper
--        and exists (membership of 'authenticated')
--
-- and the branch is skipped entirely (`raise notice ... grants stay role-only`)
-- when no such login exists yet.
--
-- On a developer machine the login already exists, because pg_roles is
-- CLUSTER-wide and an earlier database on the same server provisioned it. On a
-- BRAND-NEW cluster -- which is exactly what CI is, postgres:16 in a container --
-- the ordering makes correct provisioning impossible:
--
--     npm run migrate          -> 000049 finds no login, grants nothing
--     npm run db:provision-runtime
--         -> requires public.schema_migrations to exist (so it must run second)
--         -> creates the login, but has no reason to touch function grants
--
-- Nothing then grants the login execute rights, and
-- tests/db/public-payment-reachability.test.mjs fails with
--   42501 -- `public_gateway_order must be executable by the runtime login itself`.
-- It passes locally and fails in CI, with no schema difference between them.
--
-- WHY NOT RE-ORDER CI
-- -------------------
-- Granting these functions to the login is a *schema* statement that belongs to
-- the schema's own version history, not to an ordering coincidence in a test
-- pipeline. Re-ordering would still leave the rule ("the login needs these two
-- functions by name") encoded in the migration that happened to run after
-- provisioning -- i.e. wrong for every fresh cluster that isn't CI.
--
-- THE FIX
-- -------
-- Make the grant idempotent and re-runnable at any point:
--
--   * a DO block that grants to every qualifying login found NOW, and
--   * a small SECURITY DEFINER function, public.reassert_runtime_login_grants(),
--     so provisioning can apply the same rule immediately after it creates the
--     login, without the runner having to re-execute a migration.
--
-- Called from scripts/provision-runtime-role.mjs step [4/4]. Being a plain
-- function call it is idempotent, safe to run repeatedly, and does nothing when
-- no runtime login exists.
--
-- ROLLBACK
-- --------
-- Revert = drop the function and revoke the two grants from any login that
-- received them. No table, column, row or constraint is touched; no financial
-- state is affected. Grants are additive and idempotent, so a partial rollback
-- cannot corrupt anything -- the worst case is the CI test failing again.

-- 1. Apply the rule to whatever logins exist right now (idempotent).
do $do$
declare
  v_login text;
begin
  for v_login in
    select r.rolname
      from pg_roles r
     where r.rolcanlogin
       and not r.rolsuper
       and not r.rolbypassrls
       and r.rolname <> session_user
       and exists (
         select 1 from pg_auth_members m
           join pg_roles parent on parent.oid = m.roleid
          where m.member = r.oid and parent.rolname = 'authenticated')
  loop
    execute format('grant execute on function public.public_gateway_order(text) to %I', v_login);
    execute format('grant execute on function public.gateway_order_config(text) to %I', v_login);
  end loop;
end $do$;

-- 2. The same rule, callable after a login is created post-migration.
create or replace function public.reassert_runtime_login_grants()
returns integer
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_login text;
  v_count integer := 0;
begin
  for v_login in
    select r.rolname
      from pg_roles r
     where r.rolcanlogin
       and not r.rolsuper
       and not r.rolbypassrls
       and r.rolname <> session_user
       and exists (
         select 1 from pg_auth_members m
           join pg_roles parent on parent.oid = m.roleid
          where m.member = r.oid and parent.rolname = 'authenticated')
  loop
    -- Both of these are read on the public payment path BEFORE the pool drops role,
    -- so the session user (the NOINHERIT login) must hold them itself.
    execute format('grant execute on function public.public_gateway_order(text) to %I', v_login);
    execute format('grant execute on function public.gateway_order_config(text) to %I', v_login);
    v_count := v_count + 1;
  end loop;
  return v_count;
end $fn$;

-- Operator-only: this hands out execute rights, so it must never be reachable by
-- an application role. Same posture as the other administrative entry points.
revoke all on function public.reassert_runtime_login_grants() from public, anon, authenticated;

comment on function public.reassert_runtime_login_grants() is
  'Re-applies EXECUTE on public_gateway_order/gateway_order_config to every runtime login. '
  'Idempotent; exists so provisioning order cannot decide whether the public payment page works.';
