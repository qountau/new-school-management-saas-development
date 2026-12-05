-- Forward-only migration 72: match the checkout-order SELECT policy for the
-- legacy configuration RPC; foreign and unknown references both return null.
create or replace function public.platform_order_config(p_order text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'school_id', o.school_id, 'order_id', o.order_id, 'order_status', o.status,
    'amount', o.amount::text, 'currency', o.currency,
    'gateway_transid', o.gateway_transid,
    'mno_provider', o.mno_provider, 'invoice_id', o.invoice_id::text)
  from public.platform_checkout_orders o
  where o.order_id = p_order
    and (public.is_platform_admin() or public.has_permission(o.school_id, 'settings.manage'))
$$;
revoke all on function public.platform_order_config(text) from public, anon;
grant execute on function public.platform_order_config(text) to authenticated;
