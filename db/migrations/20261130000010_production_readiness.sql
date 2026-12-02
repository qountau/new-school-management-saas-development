-- ============================================================================
-- PRODUCTION READINESS — Fixed by Audit
-- ============================================================================

-- P0-2 FIX: Drop the vulnerable 5-argument function
drop function if exists public.settle_verified_platform_order(text, numeric, text, text, text);

-- P0-4: Settlement token execution path
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'settlement_service') then
    create role settlement_service nologin noinherit;
  end if;
end $$;

grant execute on function public.issue_settlement_token(uuid, text, numeric, text, text, text) to settlement_service;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from public, anon, authenticated;
grant insert, select, update on public.settlement_verifications to settlement_service;

-- P0-2 + P0-3 + P1-1: create_platform_checkout()
drop function if exists public.create_platform_checkout(uuid, uuid, text);
create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns table (order_id text, public_token text, reused boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_inv record; v_new_order text; v_new_token text; v_id uuid; v_existing record; v_lock_key bigint; v_enabled text;
begin
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled <> 'on' then raise exception 'Platform payments are disabled' using errcode = '55000'; end if;

  if not public.is_platform_admin() and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  select * into v_inv from public.platform_subscription_invoices where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;

  v_lock_key := ('x' || substr(replace(p_invoice::text, '-', ''), 1, 15))::bit(60)::bigint;
  perform pg_advisory_xact_lock(v_lock_key);

  select pco.id, pco.order_id, pco.public_token into v_existing
    from public.platform_checkout_orders pco
    where pco.invoice_id = p_invoice and pco.status in ('pending', 'processing')
    order by pco.initiated_at desc limit 1;

  if found then
    order_id := v_existing.order_id; public_token := v_existing.public_token; reused := true; return next; return;
  end if;

  v_new_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_new_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by)
  values (p_school, p_invoice, v_new_order, v_new_token, v_inv.total_amount, v_inv.currency, p_mno_provider, auth.uid())
  returning id into v_id;

  order_id := v_new_order; public_token := v_new_token; reused := false; return next;
end $$;
grant execute on function public.create_platform_checkout(uuid, uuid, text) to authenticated;

-- P0-5 + P1-4: record_platform_payment() (Validates order BEFORE insert)
drop function if exists public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text);
create or replace function public.record_platform_payment(
  p_school uuid, p_invoice uuid, p_amount numeric, p_method text,
  p_reference text, p_idempotency_key text, p_payer_name text default null,
  p_order_id text default null, p_provider_ref text default null, p_transid text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv record; v_payment uuid; v_receipt uuid; v_caller uuid; v_existing uuid; v_receipt_num text; v_order_check record;
begin
  v_caller := auth.uid();
  if v_caller is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if not public.is_platform_admin() and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_method not in ('bank_transfer', 'manual') then
    raise exception 'Method not allowed. Use settlement path.' using errcode = '22023';
  end if;

  -- SECURITY FIX: Validate order ownership BEFORE inserting payment
  if p_order_id is not null then
    select * into v_order_check from public.platform_checkout_orders 
    where order_id = p_order_id and school_id = p_school and invoice_id = p_invoice;
    if not found then raise exception 'Order does not match school and invoice' using errcode = '42501'; end if;
  end if;

  select id into v_existing from public.platform_subscription_payments where idempotency_key = p_idempotency_key;
  if found then return v_existing; end if;

  select * into v_inv from public.platform_subscription_invoices where id = p_invoice and school_id = p_school and status = 'issued';
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if p_amount <> v_inv.total_amount then raise exception 'Amount mismatch' using errcode = '22023'; end if;

  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference, gateway_transid, payer_name, idempotency_key, order_id, recorded_by)
  values (p_school, p_invoice, p_amount, v_inv.currency, p_method, p_provider_ref, p_transid, p_payer_name, p_idempotency_key, p_order_id, v_caller)
  returning id into v_payment;

  update public.platform_subscription_invoices set status = 'paid', paid_at = now() where id = p_invoice;

  if p_order_id is not null then
    update public.platform_checkout_orders set status = 'paid', settled_at = now() where order_id = p_order_id and status IN ('pending', 'processing');
  end if;

  v_receipt_num := 'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0');
  insert into public.platform_receipts (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment, v_receipt_num, p_amount, v_inv.currency, now(), v_caller) returning id into v_receipt;

  -- FIX: changed_at and changed_by
  update public.school_subscriptions set status = 'active', renews_on = v_inv.period_end, changed_at = now(), changed_by = v_caller where school_id = p_school;
  return v_payment;
end $$;
revoke all on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) from public;
grant execute on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) to authenticated;

-- P1-1 (continued): Unique partial index
drop index if exists public.platform_checkout_one_active_per_invoice;
create unique index platform_checkout_one_active_per_invoice on public.platform_checkout_orders (invoice_id) where status in ('pending', 'processing');

do $$ begin
  if not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'platform_receipt_seq' and c.relkind = 'S') then
    create sequence public.platform_receipt_seq start 1;
  end if;
end $$;