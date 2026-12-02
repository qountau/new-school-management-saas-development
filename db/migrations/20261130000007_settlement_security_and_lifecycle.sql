-- ============================================================================
-- Settlement security hardening + platform lifecycle fixes.
--
-- 1. sync_platform_checkout: add caller authorization check.
--    Only platform admins or the school owner (settings.manage) may settle.
--
-- 2. record_platform_payment: add caller authorization check.
--    Same as above — prevents direct forging of platform payments.
--
-- 3. create_platform_checkout: allow platform admins even without school
--    membership (they manage all schools operationally).
--
-- 4. gateway_order_config: return the STORED order provider
--    (o.gateway_reference), not the CURRENT gateway config provider.
--    This prevents historical Selcom orders from being verified against
--    current AzamPay credentials.
--
-- 5. Add platform_order_config() for platform checkout status verification.
--
-- 6. Revoke sync/record platform functions from PUBLIC (defense in depth).
-- ============================================================================


-- ============================================================================
-- 1. sync_platform_checkout — caller authorization
-- ============================================================================

create or replace function public.sync_platform_checkout(
  p_order text, p_status text, p_reference text, p_transid text,
  p_amount numeric, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_o record;
  v_payment uuid;
  v_caller uuid;
begin
  -- CALLER AUTHORIZATION CHECK
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  -- Look up the order first to get the school_id
  select id, school_id, invoice_id, amount, currency, status, mno_provider
    into v_o from public.platform_checkout_orders where order_id = p_order;
  if not found then
    raise exception 'Platform checkout order not found' using errcode = 'P0002';
  end if;

  -- Caller must be platform admin OR school member with settings.manage
  if not public.is_platform_admin()
     and not (public.is_school_member(v_o.school_id)
              and public.has_permission(v_o.school_id, 'settings.manage')) then
    raise exception 'Permission denied: platform admin or settings.manage required' using errcode = '42501';
  end if;

  -- Idempotent: already settled
  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'already_settled', true);
  end if;

  if p_status not in ('paid', 'failed', 'cancelled', 'expired', 'pending', 'processing') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;

  -- Serialize concurrent callbacks
  perform pg_advisory_xact_lock(hashtextextended('platform:' || p_order, 0));

  -- Re-fetch under lock
  select * into v_o from public.platform_checkout_orders where order_id = p_order for update;

  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'already_settled', true);
  end if;

  if p_status = 'paid' then
    if p_amount is null or p_amount <> v_o.amount then
      raise exception 'Amount mismatch' using errcode = '22023';
    end if;

    -- Record the platform payment (this also renews the subscription)
    v_payment := public.record_platform_payment(
      v_o.school_id, v_o.invoice_id, p_amount, 'mobile_money',
      coalesce(nullif(btrim(p_transid), ''), nullif(btrim(p_reference), ''), 'PCO-' || p_order),
      'gwo:' || p_order,
      null, p_order, p_reference, p_transid
    );

    update public.platform_checkout_orders
       set status = 'paid', settled_at = now(),
           gateway_reference = coalesce(nullif(btrim(p_reference), ''), gateway_reference),
           gateway_transid = coalesce(nullif(btrim(p_transid), ''), gateway_transid)
     where order_id = p_order;

    insert into public.platform_checkout_events (order_id, kind, payload, result)
    values (p_order, 'sync', jsonb_build_object(
      'status', 'paid', 'amount', p_amount::text, 'reference', p_reference,
      'transid', p_transid, 'called_by', v_caller::text
    ), 'settled');

    return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
  end if;

  if p_status in ('failed', 'cancelled', 'expired') then
    if v_o.status in ('pending', 'processing') then
      update public.platform_checkout_orders
         set status = p_status, closed_at = now(), close_reason = p_reason
       where order_id = p_order;
    end if;
    return jsonb_build_object('status', p_status);
  end if;

  -- pending / processing
  update public.platform_checkout_orders set last_checked_at = now()
  where order_id = p_order;
  return jsonb_build_object('status', p_status);
end $$;


-- ============================================================================
-- 2. record_platform_payment — caller authorization
-- ============================================================================

create or replace function public.record_platform_payment(
  p_school uuid, p_invoice uuid, p_amount numeric, p_method text,
  p_reference text, p_idempotency_key text, p_payer_name text default null,
  p_order_id text default null, p_provider_ref text default null,
  p_transid text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_payment uuid;
  v_receipt uuid;
  v_caller uuid;
  v_existing uuid;
begin
  -- CALLER AUTHORIZATION CHECK
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if not public.is_platform_admin()
     and not (public.is_school_member(p_school)
              and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied: platform admin or settings.manage required' using errcode = '42501';
  end if;

  -- Idempotency
  select id into v_existing from public.platform_subscription_payments
    where idempotency_key = p_idempotency_key;
  if found then return v_existing; end if;

  -- Validate invoice
  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued';
  if not found then
    raise exception 'Platform invoice not found or not payable' using errcode = 'P0002';
  end if;

  if p_amount <> v_inv.total_amount then
    raise exception 'Payment amount does not match invoice' using errcode = '22023';
  end if;

  if p_method not in ('mobile_money', 'bank_transfer', 'manual') then
    raise exception 'Invalid payment method' using errcode = '22023';
  end if;

  -- Insert payment
  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference,
     gateway_transid, payer_name, idempotency_key, order_id, recorded_by)
  values (p_school, p_invoice, p_amount, v_inv.currency, p_method,
          p_provider_ref, p_transid, p_payer_name, p_idempotency_key,
          p_order_id, v_caller)
  returning id into v_payment;

  -- Mark invoice paid
  update public.platform_subscription_invoices
    set status = 'paid', paid_at = now()
  where id = p_invoice;

  -- Mark checkout order paid if applicable
  if p_order_id is not null then
    update public.platform_checkout_orders
      set status = 'paid', settled_at = now()
    where order_id = p_order_id and status <> 'paid';
  end if;

  -- Issue platform receipt
  insert into public.platform_receipts
    (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  select p_school, v_payment,
    'PRCT-' || lpad(nextval('platform_receipt_seq')::text, 6, '0'),
    p_amount, v_inv.currency, now(), v_caller
  returning id into v_receipt;

  -- Renew subscription
  update public.school_subscriptions
    set status = 'active',
        renews_on = v_inv.period_end,
        updated_at = now()
  where school_id = p_school;

  return v_payment;
end $$;


-- ============================================================================
-- 3. create_platform_checkout — allow platform admins
-- ============================================================================

create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_order text;
  v_token text;
  v_id uuid;
begin
  -- Allow platform admins OR school members
  if not public.is_platform_admin() and not public.is_school_member(p_school) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then
    raise exception 'Platform invoice not found or not payable' using errcode = 'P0002';
  end if;

  if p_mno_provider not in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa') then
    raise exception 'Invalid MNO provider' using errcode = '22023';
  end if;

  v_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by)
  values (p_school, p_invoice, v_order, v_token, v_inv.total_amount, v_inv.currency, p_mno_provider, auth.uid())
  returning id into v_id;

  insert into public.platform_checkout_events (order_id, kind, payload, result)
  values (v_order, 'create', jsonb_build_object(
    'invoice_id', p_invoice::text, 'amount', v_inv.total_amount::text,
    'currency', v_inv.currency, 'provider', p_mno_provider
  ), 'created');

  return jsonb_build_object('order_id', v_order, 'public_token', v_token);
end $$;


-- ============================================================================
-- 4. gateway_order_config — return STORED order provider, not current config
-- ============================================================================

create or replace function public.gateway_order_config(p_order text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'school_id', o.school_id, 'order_id', o.order_id, 'order_status', o.status,
    'amount', o.amount::text, 'currency', o.currency,
    'gateway_transid', o.gateway_transid,
    'order_provider', o.gateway_reference,
    'initiated_by', o.initiated_by,
    'provider', g.provider, 'base_url', g.base_url, 'vendor_id', g.vendor_id,
    'api_key', g.api_key, 'api_secret', g.api_secret,
    'webhook_secret', g.webhook_secret, 'is_active', g.is_active)
  from public.gateway_orders o
  left join public.payment_gateways g on g.school_id = o.school_id
  where o.order_id = p_order
$$;


-- ============================================================================
-- 5. platform_order_config — for platform checkout status verification
-- ============================================================================

create or replace function public.platform_order_config(p_order text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'school_id', o.school_id, 'order_id', o.order_id, 'order_status', o.status,
    'amount', o.amount::text, 'currency', o.currency,
    'gateway_transid', o.gateway_transid,
    'mno_provider', o.mno_provider, 'invoice_id', o.invoice_id::text)
  from public.platform_checkout_orders o
  where o.order_id = p_order
$$;
revoke execute on function public.platform_order_config(text) from public;
grant execute on function public.platform_order_config(text) to authenticated;


-- ============================================================================
-- 6. Receipt sequence (may already exist — create only if missing)
-- ============================================================================

do $$ begin
  if not exists (select 1 from pg_class where relname = 'platform_receipt_seq' and relkind = 'S') then
    create sequence public.platform_receipt_seq start 1;
  end if;
end $$;


-- ============================================================================
-- 7. Defense in depth
-- ============================================================================

revoke execute on function public.sync_platform_checkout(text, text, text, text, numeric, text) from public;
revoke execute on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) from public;
revoke execute on function public.create_platform_checkout(uuid, uuid, text) from public;
