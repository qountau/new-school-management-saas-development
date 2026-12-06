-- ============================================================================
-- Section 3 F1 (Medium): the platform-payment capability read ran on the raw
-- pool, so the runtime login had to read tables it deliberately cannot read.
--
-- MEASURED BEFORE (fresh database, freshly provisioned NOINHERIT login with the
-- provisioned contract of zero direct table grants):
--
--   select ... from public.platform_checkout_orders where public_token = $1
--     as verify_runtime                      -> 42501 permission denied for table platform_checkout_orders
--     same query, SET LOCAL ROLE authenticated-> OK, 1 row
--
-- So GET /api/payments/platform/status/<token>, POST .../poll-status and the
-- provider webhook's own order lookup all failed on a correctly provisioned
-- database. This is the S2-012 class again (fixed there for the school-fee page
-- only, with the invariant encoded in tests/db/public-payment-reachability).
--
-- THE FIX IS NOT A GRANT.
--
-- platform_checkout_orders, platform_subscription_invoices, platform_receipts
-- and unmatched_payments carry other schools' money. Handing any of them to the
-- runtime login would defeat the contract that provisioning enforces
-- ("[4/4] zero direct table grants") and would let a forgotten `where school_id`
-- leak across tenants. Instead the read moves behind SECURITY DEFINER functions,
-- exactly like public_gateway_order(token):
--
--   1. public.public_platform_order(token)        -> the allow-listed projection
--      the status page and the poll need. Capability is the 32-hex token.
--      Granted to `authenticated` (mirroring public_gateway_order) and to the
--      runtime logins themselves, never to `anon`.
--
--   2. public.platform_order_by_reference(order)  -> the four fields the
--      webhook needs to hand an order to reconcilePlatformOrder. Not granted to
--      `authenticated`: no tenant-facing path needs it, so it stays with the
--      runtime logins only.
--
-- Neither function returns api_key / api_secret / webhook_secret.
--
-- SIDE EFFECT, ALSO A FIX: public.gateway_order_config(order) returns a school's
-- raw payment-provider credentials. Since S2-012 it was granted to the runtime
-- login so a pre-role call in the online-payment action could read it; that call
-- now runs inside withUser(), so the login's grant is a read it never uses. It is
-- revoked here. The online-payment action reads payment_gateways inside
-- withUser(authenticated) instead of on the raw pool, so the secret read is
-- tenant-scoped by RLS and reachable only by a signed-in school member.
--
-- ROLLBACK
-- --------
-- drop function public.public_platform_order(text);
-- drop function public.platform_order_by_reference(text);
-- restore the prior reassert_runtime_login_grants() body and re-run provisioning.
-- No table, column or row is touched; no financial state changes.
-- ============================================================================

-- 1. Capability lookup by public token: the projection the status page needs.
create or replace function public.public_platform_order(p_token text)
returns jsonb
language sql
security definer
set search_path = ''
stable
as $$
  select to_jsonb(v)
    from (
      select o.order_id,
             o.school_id,
             o.invoice_id,
             o.status,
             o.amount::text   as amount,
             o.currency::text as currency,
             o.mno_provider,
             o.gateway_transid,
             i.invoice_number,
             (select pr.receipt_number
                from public.platform_subscription_payments psp
                join public.platform_receipts pr on pr.payment_id = psp.id
               where psp.order_id = o.order_id
               limit 1) as receipt_number,
             (o.next_check_at is not null and (o.status in ('pending', 'processing')
                or (o.status = 'expired' and o.closed_at > now() - interval '24 hours'))) as reconciling,
             o.next_check_at::text as next_check_at,
             o.check_attempts,
             o.window_ends_at::text as window_ends_at,
             (select u.status
                from public.unmatched_payments u
               where u.domain = 'platform_subscription' and u.order_id = o.order_id) as late_payment_review
        from public.platform_checkout_orders o
        left join public.platform_subscription_invoices i on i.id = o.invoice_id
       where o.public_token = p_token
    ) v
$$;

revoke all on function public.public_platform_order(text) from public, anon;
grant execute on function public.public_platform_order(text) to authenticated;

comment on function public.public_platform_order(text) is
  'Capability read for the public platform checkout page. The 32-hex token is the '
  'credential; the projection is allow-listed and never carries provider secrets.';

-- 2. Order reference -> the fields the provider webhook needs to reconcile.
--    Not granted to `authenticated`: no tenant-facing path needs it.
create or replace function public.platform_order_by_reference(p_order_id text)
returns jsonb
language sql
security definer
set search_path = ''
stable
as $$
  select to_jsonb(v)
    from (
      select o.order_id,
             o.school_id,
             o.invoice_id,
             o.amount::text   as amount,
             o.currency::text as currency,
             o.mno_provider,
             o.gateway_transid,
             o.status
        from public.platform_checkout_orders o
       where o.order_id = p_order_id
    ) v
$$;

revoke all on function public.platform_order_by_reference(text) from public, anon, authenticated;

comment on function public.platform_order_by_reference(text) is
  'Bearer-secreted webhook lookup: order reference in, the reconcile inputs out. '
  'Runtime-login only; never granted to an application role.';

-- 3. Apply the rule to the logins that exist right now (idempotent), and drop the
--    provider-credential grant the login no longer needs.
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
    execute format('grant execute on function public.public_platform_order(text) to %I', v_login);
    execute format('grant execute on function public.platform_order_by_reference(text) to %I', v_login);
    -- The pre-role config read is gone; the login must not keep the secret read.
    execute format('revoke execute on function public.gateway_order_config(text) from %I', v_login);
  end loop;
end $do$;

-- 4. Keep the provisioning-time re-assertion authoritative for fresh clusters,
--    where the login is created AFTER migrations (the S2-012 ordering trap).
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
    -- Read on the public payment path BEFORE the pool drops role, so the
    -- session user (the NOINHERIT login) must hold them itself.
    execute format('grant execute on function public.public_gateway_order(text) to %I', v_login);
    execute format('grant execute on function public.public_platform_order(text) to %I', v_login);
    execute format('grant execute on function public.platform_order_by_reference(text) to %I', v_login);
    -- Section 3 F1: the login must NOT hold the provider-credential read.
    execute format('revoke execute on function public.gateway_order_config(text) from %I', v_login);
    v_count := v_count + 1;
  end loop;
  return v_count;
end $fn$;

revoke all on function public.reassert_runtime_login_grants() from public, anon, authenticated;

comment on function public.reassert_runtime_login_grants() is
  'Re-applies the runtime-login function grants (public_gateway_order, public_platform_order, '
  'platform_order_by_reference) and revokes gateway_order_config. Idempotent; exists so '
  'provisioning order cannot decide whether a public payment page works.';
