-- ============================================================================
-- PRODUCTION READINESS — 1 December 2026 (FIXED by Audit)
-- ============================================================================

-- P0-2 FIX: Drop functions that are changing return types or signatures
drop function if exists public.create_platform_checkout(uuid, uuid, text);
drop function if exists public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text);

-- ============================================================================
-- P0-4: Settlement token execution path
-- ============================================================================

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'settlement_service') then
    create role settlement_service nologin noinherit;
  end if;
end $$;

grant execute on function public.issue_settlement_token(uuid, text, numeric, text, text, text) to settlement_service;

revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from public;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from anon;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from authenticated;

grant insert, select on public.settlement_verifications to settlement_service;
grant update on public.settlement_verifications to settlement_service;

grant execute on function public.settle_verified_gateway_order(text) to authenticated;
grant execute on function public.settle_verified_platform_order(text) to authenticated;

-- FIX: Allow the app (authenticated role) to assume the settlement_service role
grant settlement_service to authenticated;


-- ============================================================================
-- P0-2 + P0-3 + P1-1: create_platform_checkout()
-- ============================================================================

create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns table (order_id text, public_token text, reused boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_new_order text;
  v_new_token text;
  v_id uuid;
  v_existing record;
  v_lock_key bigint;
  v_enabled text;
begin
  -- Check kill switch
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled <> 'on' then
    raise exception 'Platform payments are disabled' using errcode = '55000';
  end if;

  -- AUTHORIZATION FIX: Enforce settings.manage in SQL
  if not public.is_platform_admin() 
     and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied: platform admin or settings.manage required' using errcode = '42501';
  end if;

  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then
    raise exception 'Platform invoice not found or not payable' using errcode = 'P0002';
  end if;

  if p_mno_provider not in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa') then
    raise exception 'Invalid MNO provider' using errcode = '22023';
  end if;

  v_lock_key := ('x' || substr(replace(p_invoice::text, '-', ''), 1, 15))::bit(60)::bigint;
  perform pg_advisory_xact_lock(v_lock_key);

  select pco.id, pco.order_id, pco.public_token into v_existing
    from public.platform_checkout_orders pco
    where pco.invoice_id = p_invoice
      and pco.status in ('pending', 'processing')
    order by pco.initiated_at desc
    limit 1;

  if found then
    order_id := v_existing.order_id;
    public_token := v_existing.public_token;
    reused := true;
    return next;
    return;
  end if;

  v_new_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_new_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by)
  values (p_school, p_invoice, v_new_order, v_new_token, v_inv.total_amount, v_inv.currency, p_mno_provider, auth.uid())
  returning id into v_id;

  insert into public.platform_checkout_events (order_id, kind, payload, result)
  values (v_new_order, 'create', jsonb_build_object(
    'invoice_id', p_invoice::text, 'amount', v_inv.total_amount::text,
    'currency', v_inv.currency, 'provider', p_mno_provider
  ), 'created');

  order_id := v_new_order;
  public_token := v_new_token;
  reused := false;
  return next;
end $$;

grant execute on function public.create_platform_checkout(uuid, uuid, text) to authenticated;


-- ============================================================================
-- P0-5: record_platform_payment()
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
  v_receipt_num text;
begin
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  
  if not public.is_platform_admin()
     and not (public.is_school_member(p_school)
              and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied: platform admin or settings.manage required' using errcode = '42501';
  end if;

  if p_method not in ('bank_transfer', 'manual') then
    raise exception 'Method % is not allowed for direct recording. Gateway payments must use the verified settlement path.', p_method
      using errcode = '22023';
  end if;

  select id into v_existing from public.platform_subscription_payments
    where idempotency_key = p_idempotency_key;
  if found then return v_existing; end if;

  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued';
  if not found then
    raise exception 'Platform invoice not found or not payable' using errcode = 'P0002';
  end if;
  if p_amount <> v_inv.total_amount then
    raise exception 'Payment amount does not match invoice' using errcode = '22023';
  end if;

  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference,
     gateway_transid, payer_name, idempotency_key, order_id, recorded_by)
  values (p_school, p_invoice, p_amount, v_inv.currency, p_method,
          p_provider_ref, p_transid, p_payer_name, p_idempotency_key,
          p_order_id, v_caller)
  returning id into v_payment;

  update public.platform_subscription_invoices
    set status = 'paid', paid_at = now()
  where id = p_invoice;

  -- SECURITY FIX: Validate that the order belongs to this school and invoice
  if p_order_id is not null then
    update public.platform_checkout_orders
      set status = 'paid', settled_at = now()
    where order_id = p_order_id 
      and school_id = p_school 
      and invoice_id = p_invoice
      and status <> 'paid';
  end if;

  v_receipt_num := 'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0');

  insert into public.platform_receipts
    (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment, v_receipt_num, p_amount, v_inv.currency, now(), v_caller)
  returning id into v_receipt;

  update public.school_subscriptions
    set status = 'active',
        renews_on = v_inv.period_end,
        changed_at = now(),
        changed_by = v_caller
  where school_id = p_school;

  return v_payment;
end $$;

revoke all on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) from public;
grant execute on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) to authenticated;


-- ============================================================================
-- P1-1 (continued): Unique partial index
-- ============================================================================

drop index if exists public.platform_checkout_one_active_per_invoice;

create unique index platform_checkout_one_active_per_invoice
  on public.platform_checkout_orders (invoice_id)
  where status in ('pending', 'processing');


do $$ begin
  if not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relname = 'platform_receipt_seq' and c.relkind = 'S') then
    create sequence public.platform_receipt_seq start 1;
  end if;
end $$;