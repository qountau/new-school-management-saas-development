-- ============================================================================
-- S2-012 (High): the public payment page and the gateway verify path could not
-- run at all in production.
--
-- The app connects as the RUNTIME LOGIN (NOINHERIT, member of `authenticated`).
-- Query paths that work as the owner or inside `withUser()` were never exercised
-- as the bare login on the pool:
--
--   publicOrder()  -> select public.public_gateway_order($1)      unqualified call
--   verifyAndSettleOrder() -> select public.gateway_order_config($1)  unqualified call
--   log()          -> select public.log_gateway_event(...)        inherits the caller's role
--
-- Both functions were revoked from PUBLIC by 20260101000015 and never granted to
-- anything, so their ACL is `{postgres=X/postgres}`. Measured on the runtime
-- login (production-equivalent, NOINHERIT, no role drop):
--
--   public_gateway_order  as session login -> 42501
--   public_gateway_order  as authenticated -> 42501
--   gateway_order_config  as session login -> 42501
--   gateway_order_config  as authenticated -> 42501
--
-- Consequence: /pay/<token> threw a 42501 (the parent saw a 500 on the link from
-- their SMS, not even a 404), /api/payments/status/<token> returned nothing, and
-- every gateway verification stopped at the config lookup.
--
-- A blanket grant is NOT the fix: gateway_order_config() returns the school's raw
-- api_key / api_secret / webhook_secret in its result, so granting it to an
-- application role would let any authenticated user read the payment provider
-- credentials for any school whose order reference they can guess. This
-- migration therefore separates the two consumers:
--
--   1. public_gateway_order(token)  — the capability is the token. Only masked,
--      non-sensitive fields. Deliberately NOT granted to `anon`: Section 1 (R10-01)
--      forbids any SECURITY DEFINER being executable without an identity, because
--      it would run with the owner's RLS bypass. The page is served server-side by
--      the trusted runtime login, which is what gets the grant.
--   2. gateway_order_config(order)  — carries the provider secrets. Now role-gated
--      to `settlement_service` (NOLOGIN; the webhook path already runs its
--      settlement work under it) and to the runtime login itself for the one read
--      that happens before it drops role. A signed provider callback must not be
--      able to read another school's credentials by order id.
--   3. log_gateway_event(...)       — granted to `settlement_service` ONLY. NOT to
--      authenticated: the function has no school check of its own, so granting it
--      to an application role would let any signed-in user forge audit rows for
--      any school. The webhook's log() helper therefore runs inside the trusted
--      worker role (see lib/payments/webhook.ts) instead of gaining a grant.
--
-- Rollback/recovery: revoke the grants. Both functions are unchanged, so reverting
-- restores exactly the pre-S2-012 (broken) reachability without touching data.
-- ============================================================================

begin;

-- 1. Public page: token is the capability, payload is already masked.
--    NOT granted to `anon` — see the R10-01 invariant above (no identity, owner RLS
--    bypass). The runtime login is NOINHERIT, so membership of `authenticated` does
--    not let it execute this without SET ROLE — which the unqualified call in
--    publicOrder() does not do — hence the by-name grant below.
grant execute on function public.public_gateway_order(text) to authenticated;

-- 2. Gateway config: never expose provider credentials to an application role.
grant execute on function public.gateway_order_config(text) to settlement_service;
-- ...and to the runtime login itself (the session user the pool connects as) for
-- the config read that happens before verifyAndSettleOrder() drops role. Discovered
-- by name, so neither a CI fixture name nor a hosted login name is hard-coded —
-- this is the same NOINHERIT reason as (1).
do $do$
declare
  v_login text;
begin
  select r.rolname into v_login
    from pg_roles r
   where r.rolcanlogin
     and not r.rolsuper
     and r.rolname <> session_user
     and exists (
       select 1 from pg_auth_members m
         join pg_roles parent on parent.oid = m.roleid
        where m.member = r.oid and parent.rolname = 'authenticated')
   order by r.rolname
   limit 1;
  if v_login is null then
    raise notice 'S2-012: no runtime login found; grants stay role-only';
  else
    execute format('grant execute on function public.gateway_order_config(text) to %I', v_login);
    execute format('grant execute on function public.public_gateway_order(text) to %I', v_login);
  end if;
end $do$;

-- 3. Gateway event log: trusted service boundary only (never an application role).
grant execute on function public.log_gateway_event(uuid, text, text, jsonb, text) to settlement_service;

comment on function public.public_gateway_order(text) is
  'S2-012: public payment page read. Token is the capability; payload is masked. Granted to anon/authenticated.';
comment on function public.gateway_order_config(text) is
  'S2-012: carries provider credentials. Granted to settlement_service and the runtime login only — never to an application role.';

commit;
