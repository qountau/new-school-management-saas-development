-- ============================================================================
-- Critical security and correctness fixes for online payments.
--
-- 1. pgReferenceId fix: gateway_order_config now returns gateway_transid
--    so the webhook/status-polling path can use AzamPay's own transactionId
--    (not our internal order_id) for status lookups.
--
-- 2. sync_gateway_order caller permission check: adds a check that the
--    CALLER (not just the settlement actor) holds finance.record_payment
--    on the school. This prevents any authenticated user who knows an
--    order ID from forging a settlement.
--
-- 3. Explicit revoke from PUBLIC on sync_gateway_order as defense-in-depth.
-- ============================================================================


-- ============================================================================
-- 1. Update gateway_order_config to include gateway_transid
-- ============================================================================

create or replace function public.gateway_order_config(p_order text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'school_id', o.school_id, 'order_id', o.order_id, 'order_status', o.status,
    'amount', o.amount::text, 'currency', o.currency,
    'gateway_transid', o.gateway_transid,
    'provider', g.provider, 'base_url', g.base_url, 'vendor_id', g.vendor_id,
    'api_key', g.api_key, 'api_secret', g.api_secret,
    'webhook_secret', g.webhook_secret, 'is_active', g.is_active)
  from public.gateway_orders o
  left join public.payment_gateways g on g.school_id = o.school_id
  where o.order_id = p_order
$$;


-- ============================================================================
-- 2. Add caller permission check to sync_gateway_order
--
-- The function is SECURITY DEFINER (runs as table owner), so without this
-- check any authenticated user who knows an order_id and its amount could
-- call sync_gateway_order('school', 'order', 'paid', ...) and create a
-- real payment without AzamPay verification.
--
-- The fix: at the top of the function, verify that the current caller
-- (auth.uid()) holds finance.record_payment on the school. Platform admins
-- are also allowed (they manage all schools operationally).
--
-- This does NOT break the existing staff sync/cancel actions because those
-- actions run through withUser() which sets auth.uid() to the staff member,
-- and staff members already hold finance.record_payment.
-- ============================================================================

create or replace function public.sync_gateway_order(
  p_school uuid, p_order text, p_status text, p_reference text, p_transid text,
  p_amount numeric, p_payer text, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_o public.gateway_orders%rowtype;
  v_payment uuid;
  v_ref text;
  v_actor uuid;
  v_caller uuid;
begin
  -- -----------------------------------------------------------------------
  -- CALLER PERMISSION CHECK (security fix)
  -- The caller must hold finance.record_payment on this school,
  -- OR be a platform admin. Without this, any authenticated user could
  -- forge a settlement by calling this function directly.
  -- -----------------------------------------------------------------------
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if not public.is_platform_admin() and not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied: finance.record_payment required' using errcode = '42501';
  end if;

  -- -----------------------------------------------------------------------
  -- Status validation
  -- -----------------------------------------------------------------------
  if p_status not in ('paid', 'failed', 'cancelled', 'expired', 'pending', 'processing') then
    raise exception 'Invalid gateway status' using errcode = '22023';
  end if;

  -- Serialise webhook + staff sync racing on the same order.
  perform pg_advisory_xact_lock(hashtextextended(p_school::text || ':' || p_order, 0));
  select * into v_o from public.gateway_orders
    where school_id = p_school and order_id = p_order for update;
  if not found then
    raise exception 'Gateway order not found' using errcode = 'P0002';
  end if;

  -- Idempotent replay: an already-settled order always answers with its payment.
  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'payment_id', v_o.payment_id);
  end if;

  if p_status = 'paid' then
    if p_amount is null or p_amount <> v_o.amount then
      raise exception 'Gateway amount does not match the order' using errcode = '22023';
    end if;
    v_ref := coalesce(nullif(btrim(coalesce(p_transid, '')), ''),
                      nullif(btrim(coalesce(p_reference, '')), ''),
                      'GWO-' || p_order);
    -- Settle as the initiator; if they can no longer record payments (member
    -- removed since the order was made), fall back to another ACTIVE member
    -- holding the permission, owners first. Money must never stall.
    v_actor := v_o.initiated_by;
    if not exists (
      select 1
      from public.school_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
      join public.role_permissions rp on rp.school_id = r.school_id and rp.role_id = r.id
      join public.permissions p on p.id = rp.permission_id and p.key = 'finance.record_payment'
      where m.school_id = p_school and m.user_id = v_actor and m.status = 'active'
    ) then
      select m.user_id into v_actor
      from public.school_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
      join public.role_permissions rp on rp.school_id = r.school_id and rp.role_id = r.id
      join public.permissions p on p.id = rp.permission_id and p.key = 'finance.record_payment'
      where m.school_id = p_school and m.status = 'active'
      order by case when r.key = 'school_owner' then 0 else 1 end, m.created_at
      limit 1;
    end if;
    if v_actor is null then
      raise exception 'No active member with finance.record_payment remains in this school' using errcode = '55000';
    end if;
    perform set_config('request.jwt.claim.sub', v_actor::text, true);
    v_payment := public.record_payment(p_school, v_o.student_id, p_amount, 'mobile_money', v_ref,
                                       current_date, p_payer, 'gwo:' || v_o.order_id, v_o.invoice_id);
    update public.gateway_orders
       set status = 'paid', payment_id = v_payment,
           gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
           gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid),
           buyer_name = coalesce(nullif(btrim(coalesce(p_payer, '')), ''), buyer_name),
           settled_at = now(), last_checked_at = now(),
           closed_at = null, close_reason = null
     where id = v_o.id;
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (p_school, p_order, 'sync',
            jsonb_build_object('gateway_status', 'paid', 'amount', p_amount::text, 'reference', p_reference,
                               'transid', p_transid, 'settled_as', v_actor::text, 'called_by', v_caller::text),
            'settled:' || v_payment::text);
    return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
  end if;

  if p_status in ('failed', 'cancelled', 'expired') then
    if v_o.status in ('pending', 'processing') then
      update public.gateway_orders
         set status = p_status, closed_at = now(), close_reason = p_reason,
             last_checked_at = now(),
             gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
             gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid)
       where id = v_o.id;
      insert into public.gateway_events (school_id, order_id, kind, payload, result)
      values (p_school, p_order, 'sync',
              jsonb_build_object('gateway_status', p_status, 'reason', p_reason,
                                 'reference', p_reference, 'transid', p_transid,
                                 'called_by', v_caller::text),
              p_status);
    end if;
    return jsonb_build_object('status', p_status);
  end if;

  -- pending / processing
  update public.gateway_orders set last_checked_at = now(),
    gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
    gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid)
  where id = v_o.id;
  return jsonb_build_object('status', p_status);
end $$;


-- ============================================================================
-- 3. Defense-in-depth: revoke EXECUTE from PUBLIC
--    (the default-privileges revoke in the foundation migration should
--     already prevent PUBLIC access, but this is belt-and-braces)
-- ============================================================================
revoke execute on function public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text) from public;
