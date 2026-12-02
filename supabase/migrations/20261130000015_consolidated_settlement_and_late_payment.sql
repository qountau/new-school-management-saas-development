-- ============================================================================
-- CONSOLIDATED MIGRATION: Settlement Contract + Late Payment Policy
-- 
-- This migration consolidates and fixes:
-- - 20261130000012_audit_p0_p1_fixes.sql
-- - 20261130000012_settlement_contract_and_late_payment_policy.sql
--
-- Resolves P0: Duplicate migration version conflict
-- Resolves P0: Function signature mismatch for issue_settlement_token()
-- Resolves P0: Column type mismatch for verified_currency
-- Resolves P1: Reconciliation worker eligibility
-- Resolves P1: Unmatched payment resolution validation
-- Resolves P1: Manual payment idempotency
-- ============================================================================

-- ============================================================================
-- PHASE 1: Settlement Service Role Setup
-- ============================================================================

-- Create settlement_service role if not exists
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'settlement_service') then
    create role settlement_service nologin noinherit;
  end if;
end $$;

-- Grant only to the migration/connection role (portable to hosted Supabase).
do $$ begin
  execute format('grant settlement_service to %I', current_user);
exception when duplicate_object then null;
end $$;

-- ============================================================================
-- PHASE 2: Settlement Verifications Schema
-- ============================================================================

-- Verification rows are ephemeral (10-minute lifetime), not financial history.
-- Clear them before converging installations where the former 000012 migration
-- created verified_currency as text or left NULL rows behind.
delete from public.settlement_verifications;

alter table public.settlement_verifications
  add column if not exists consumed_at timestamptz,
  add column if not exists verified_currency char(3),
  add column if not exists issued_by name not null default current_user;

alter table public.settlement_verifications
  alter column verified_currency type char(3) using upper(btrim(verified_currency))::char(3),
  alter column verified_currency set not null;

-- Add constraints
alter table public.settlement_verifications
  drop constraint if exists settlement_verifications_currency_chk,
  drop constraint if exists settlement_verifications_amount_chk,
  drop constraint if exists settlement_verifications_consumed_chk,
  drop constraint if exists settlement_verifications_domain_order_chk;

alter table public.settlement_verifications
  add constraint settlement_verifications_currency_chk 
    check (verified_currency ~ '^[A-Z]{3}$'),
  add constraint settlement_verifications_amount_chk 
    check (verified_amount > 0),
  add constraint settlement_verifications_consumed_chk 
    check (consumed = (consumed_at is not null)),
  add constraint settlement_verifications_domain_order_chk check (
    (domain = 'school_fee' and order_id ~ '^pay[0-9]{6}-[0-9a-z]{4,16}$')
    or (domain = 'platform_subscription' and order_id ~ '^sub[0-9]{6}-[0-9a-z]{4,16}$')
  );

-- Enable RLS and revoke direct access
alter table public.settlement_verifications enable row level security;
revoke all on public.settlement_verifications from public, anon, authenticated, settlement_service;
create index if not exists settlement_verifications_expiry_idx 
  on public.settlement_verifications (expires_at);

-- ============================================================================
-- PHASE 3: Unmatched Payments Table (Late Payment Review Queue)
-- ============================================================================

create table if not exists public.unmatched_payments (
  id uuid primary key default gen_random_uuid(),
  domain text not null check (domain in ('school_fee', 'platform_subscription')),
  school_id uuid not null references public.schools (id) on delete cascade,
  order_id text not null,
  invoice_id uuid,
  amount numeric(14, 2) not null check (amount > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  gateway_transid text,
  gateway_reference text,
  reason text not null check (reason in (
    'late_after_closure', 'amount_mismatch', 'currency_mismatch', 'invoice_not_open'
  )),
  order_status_at_receipt text,
  status text not null default 'pending_review'
    check (status in ('pending_review', 'applied', 'refund_required', 'dismissed')),
  seen_count int not null default 1,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  resolved_by uuid references auth.users (id) on delete set null,
  resolved_at timestamptz,
  resolution_note text check (resolution_note is null or char_length(resolution_note) between 5 and 500),
  resolved_payment_id uuid,
  unique (domain, order_id),
  check ((status = 'pending_review') = (resolved_at is null))
);

create index if not exists unmatched_payments_queue_idx
  on public.unmatched_payments (domain, status, first_seen_at);

alter table public.unmatched_payments enable row level security;

drop policy if exists unmatched_payments_read on public.unmatched_payments;
create policy unmatched_payments_read on public.unmatched_payments for select to authenticated
  using (
    public.is_platform_admin()
    or (domain = 'school_fee' and public.has_permission(school_id, 'finance.record_payment'))
    or (domain = 'platform_subscription' and public.is_school_member(school_id)
        and public.has_permission(school_id, 'settings.manage'))
  );

revoke all on public.unmatched_payments from public, anon, authenticated;
grant select on public.unmatched_payments to authenticated;

-- ============================================================================
-- PHASE 4: Closed Order Status Guard (Database Invariant)
-- ============================================================================

create or replace function public.guard_closed_order_status()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.status in ('cancelled', 'expired', 'failed')
     and new.status is distinct from old.status
     and new.status in ('paid', 'pending', 'processing') then
    raise exception 'Order % is % and cannot become %: late payments are routed to unmatched_payments for staff review',
      old.order_id, old.status, new.status using errcode = '55000';
  end if;
  return new;
end $$;

drop trigger if exists guard_closed_gateway_order on public.gateway_orders;
create trigger guard_closed_gateway_order 
  before update of status on public.gateway_orders
  for each row execute function public.guard_closed_order_status();

drop trigger if exists guard_closed_platform_order on public.platform_checkout_orders;
create trigger guard_closed_platform_order 
  before update of status on public.platform_checkout_orders
  for each row execute function public.guard_closed_order_status();

-- ============================================================================
-- PHASE 5: Record Unmatched Payment (Idempotent)
-- ============================================================================

create or replace function public.record_unmatched_payment(
  p_domain text, p_school uuid, p_order text, p_invoice uuid, p_amount numeric,
  p_currency text, p_transid text, p_reference text, p_reason text, p_order_status text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.unmatched_payments
    (domain, school_id, order_id, invoice_id, amount, currency, gateway_transid,
     gateway_reference, reason, order_status_at_receipt)
  values (p_domain, p_school, p_order, p_invoice, p_amount, p_currency, p_transid,
          p_reference, p_reason, p_order_status)
  on conflict (domain, order_id) do update
    set seen_count = public.unmatched_payments.seen_count + 1, last_seen_at = now()
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.record_unmatched_payment(text, uuid, text, uuid, numeric, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_unmatched_payment(text, uuid, text, uuid, numeric, text, text, text, text, text)
  to settlement_service;

-- ============================================================================
-- PHASE 6: Issue Settlement Token (STANDARDIZED SIGNATURE)
-- 
-- Canonical parameter order:
--   p_school, p_order, p_amount, p_currency, p_transid, p_reference, p_domain
--
-- This signature includes comprehensive validation and domain binding.
-- ============================================================================

-- Drop ALL existing versions of the function
drop function if exists public.issue_settlement_token(uuid, text, numeric, text, text, text);
drop function if exists public.issue_settlement_token(uuid, text, numeric, text, text, text, text);

create or replace function public.issue_settlement_token(
  p_school uuid, 
  p_order text, 
  p_amount numeric, 
  p_currency text,
  p_transid text, 
  p_reference text, 
  p_domain text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_token text;
  v_school uuid; 
  v_amount numeric; 
  v_currency text;
begin
  -- Validate domain
  if p_domain not in ('school_fee', 'platform_subscription') then
    raise exception 'Unknown settlement domain' using errcode = '22023';
  end if;
  
  -- Validate amount
  if p_amount is null or p_amount <= 0 then
    raise exception 'Verified amount must be positive' using errcode = '22023';
  end if;
  
  -- Validate currency
  if p_currency is null or p_currency !~ '^[A-Z]{3}$' then
    raise exception 'Verified currency is required (3 uppercase letters)' using errcode = '22023';
  end if;
  
  -- Validate transaction identifier
  if nullif(btrim(coalesce(p_transid, '')), '') is null 
     and nullif(btrim(coalesce(p_reference, '')), '') is null then
    raise exception 'A provider transaction identifier is required' using errcode = '22023';
  end if;

  -- DOMAIN BINDING: verify order exists and matches parameters
  if p_domain = 'school_fee' then
    select school_id, amount, currency into v_school, v_amount, v_currency
      from public.gateway_orders where order_id = p_order;
  else
    select school_id, amount, currency into v_school, v_amount, v_currency
      from public.platform_checkout_orders where order_id = p_order;
  end if;
  
  if not found then
    raise exception 'Order does not exist in domain %', p_domain using errcode = 'P0002';
  end if;
  if v_school <> p_school then
    raise exception 'Order does not belong to this school' using errcode = '42501';
  end if;
  if v_amount <> p_amount then
    raise exception 'Verified amount does not match the order' using errcode = '22023';
  end if;
  if v_currency <> p_currency then
    raise exception 'Verified currency does not match the order' using errcode = '22023';
  end if;

  -- Generate secure token (256-bit)
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  
  insert into public.settlement_verifications
    (token, school_id, order_id, verified_amount, verified_currency,
     verified_transid, verified_reference, domain)
  values (v_token, p_school, p_order, p_amount, p_currency, p_transid, p_reference, p_domain);
  
  return v_token;
end $$;

-- Revoke from all roles except settlement_service
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text)
  to settlement_service;

-- ============================================================================
-- PHASE 7: Shared Platform Payment Application Helper
--
-- Identical to the 000014 definition (which this file previously regressed):
-- the paid invoice's billing_cycle is persisted on the subscription so the
-- next renewal is billed on the cycle the school actually paid for.
-- ============================================================================

create or replace function public._platform_apply_payment(
  p_school uuid, p_invoice uuid, p_order text, p_amount numeric, p_currency text,
  p_reference text, p_transid text, p_actor uuid, p_idempotency text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.platform_subscription_invoices%rowtype;
  v_payment uuid;
begin
  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school for update;

  if not found or v_inv.status <> 'issued' then
    raise exception 'Platform invoice is not open' using errcode = 'P0001';
  end if;
  if v_inv.total_amount <> p_amount or v_inv.currency <> p_currency then
    raise exception 'Amount or currency does not match the invoice' using errcode = '22023';
  end if;

  insert into public.platform_subscription_payments
    (school_id, invoice_id, order_id, amount, currency, method, provider_reference,
     gateway_transid, idempotency_key, recorded_by)
  values (p_school, p_invoice, p_order, p_amount, p_currency, 'mobile_money',
          p_reference, p_transid, p_idempotency, p_actor)
  returning id into v_payment;

  insert into public.platform_receipts (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment,
          'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0'),
          p_amount, p_currency, now(), p_actor);

  update public.platform_subscription_invoices
    set status = 'paid', paid_at = now()
    where id = p_invoice;

  -- Next period starts the day AFTER the paid period ends; keep the paid cycle.
  update public.school_subscriptions
     set status = 'active',
         renews_on = v_inv.period_end + 1,
         billing_cycle = v_inv.billing_cycle,
         changed_at = now(), changed_by = p_actor
   where school_id = p_school;

  return v_payment;
end $$;

revoke all on function public._platform_apply_payment(uuid, uuid, text, numeric, text, text, text, uuid, text)
  from public, anon, authenticated;

-- ============================================================================
-- PHASE 8: Verified Platform Settlement (Token Consumed Atomically)
-- ============================================================================

create or replace function public.settle_verified_platform_order(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_tok record;
  v_o public.platform_checkout_orders%rowtype;
  v_payment uuid;
  v_inv_status text;
begin
  -- Atomically consume token
  update public.settlement_verifications
     set consumed = true, consumed_at = now()
   where token = p_token and domain = 'platform_subscription'
     and consumed = false and expires_at > now()
  returning * into v_tok;
  
  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  -- Lock order for update
  perform pg_advisory_xact_lock(hashtextextended('platform:' || v_tok.order_id, 0));
  
  select * into v_o from public.platform_checkout_orders
    where order_id = v_tok.order_id and school_id = v_tok.school_id for update;
    
  if not found then
    raise exception 'Order not found for token' using errcode = 'P0002';
  end if;
  
  -- Validate amount and currency match
  if v_o.amount <> v_tok.verified_amount or v_o.currency <> v_tok.verified_currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

  -- Already settled?
  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'already_settled', true);
  end if;

  -- LATE-PAYMENT POLICY: closed order => staff review queue
  if v_o.status in ('cancelled', 'expired', 'failed') then
    perform public.record_unmatched_payment('platform_subscription', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'late_after_closure', v_o.status);
      
    insert into public.platform_checkout_events (order_id, kind, payload, result)
    values (v_o.order_id, 'sync', jsonb_build_object('order_status', v_o.status), 'unmatched-late-payment');
    
    return jsonb_build_object('status', 'unmatched', 'order_status', v_o.status, 'policy', 'late_payment_review');
  end if;

  -- Check invoice status
  select status into v_inv_status from public.platform_subscription_invoices where id = v_o.invoice_id;
  if v_inv_status is distinct from 'issued' then
    perform public.record_unmatched_payment('platform_subscription', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'invoice_not_open', v_o.status);
      
    update public.platform_checkout_orders
       set status = 'failed', closed_at = now(), close_reason = 'invoice-not-open', next_check_at = null
     where id = v_o.id;
     
    return jsonb_build_object('status', 'unmatched', 'reason', 'invoice_not_open');
  end if;

  -- Apply payment
  v_payment := public._platform_apply_payment(
    v_o.school_id, v_o.invoice_id, v_o.order_id, v_tok.verified_amount, v_tok.verified_currency,
    v_tok.verified_reference, v_tok.verified_transid, v_o.initiated_by, 'gwo:' || v_o.order_id);

  -- Mark order as paid
  update public.platform_checkout_orders
     set status = 'paid', settled_at = now(), next_check_at = null,
         gateway_reference = coalesce(v_tok.verified_reference, gateway_reference),
         gateway_transid = coalesce(v_tok.verified_transid, gateway_transid)
   where id = v_o.id;

  insert into public.platform_checkout_events (order_id, kind, payload, result)
  values (v_o.order_id, 'sync', jsonb_build_object('amount', v_o.amount::text, 'currency', v_o.currency), 'settled');
  
  return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
end $$;

revoke all on function public.settle_verified_platform_order(text) from public, anon;
grant execute on function public.settle_verified_platform_order(text) to authenticated;

-- ============================================================================
-- PHASE 9: Verified School-Fee Settlement
-- ============================================================================

create or replace function public.settle_verified_gateway_order(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_tok record;
  v_o public.gateway_orders%rowtype;
begin
  -- Atomically consume token
  update public.settlement_verifications
     set consumed = true, consumed_at = now()
   where token = p_token and domain = 'school_fee'
     and consumed = false and expires_at > now()
  returning * into v_tok;
  
  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  -- Lock order for update
  perform pg_advisory_xact_lock(hashtextextended(v_tok.school_id::text || ':' || v_tok.order_id, 0));
  
  select * into v_o from public.gateway_orders
    where school_id = v_tok.school_id and order_id = v_tok.order_id for update;
    
  if not found then
    raise exception 'Gateway order not found for token' using errcode = 'P0002';
  end if;
  
  -- Validate amount and currency match
  if v_o.amount <> v_tok.verified_amount or v_o.currency <> v_tok.verified_currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

  -- Already settled?
  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'payment_id', v_o.payment_id);
  end if;

  -- LATE-PAYMENT POLICY: closed order => staff review queue
  if v_o.status in ('cancelled', 'expired', 'failed') then
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'late_after_closure', v_o.status);
      
    return jsonb_build_object('status', 'unmatched', 'order_status', v_o.status, 'policy', 'late_payment_review');
  end if;

  -- Delegate to sync_gateway_order
  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null);
end $$;

revoke all on function public.settle_verified_gateway_order(text) from public, anon;
grant execute on function public.settle_verified_gateway_order(text) to authenticated;

-- ============================================================================
-- PHASE 10: Staff Resolution of Unmatched Payments (Enhanced Validation)
-- ============================================================================

create or replace function public.resolve_unmatched_payment(
  p_id uuid, p_resolution text, p_note text, p_payment_id uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare 
  v_u public.unmatched_payments%rowtype;
  v_payment public.payments%rowtype;
begin
  if auth.uid() is null then 
    raise exception 'Authentication required' using errcode = '28000'; 
  end if;
  
  if p_resolution not in ('applied', 'refund_required', 'dismissed') then
    raise exception 'Invalid resolution' using errcode = '22023';
  end if;
  
  if char_length(btrim(coalesce(p_note, ''))) < 5 then
    raise exception 'A note of at least 5 characters is required' using errcode = '22023';
  end if;
  
  select * into v_u from public.unmatched_payments where id = p_id for update;
  if not found then 
    raise exception 'Unmatched payment not found' using errcode = 'P0002'; 
  end if;
  
  if v_u.status <> 'pending_review' then
    raise exception 'Already resolved' using errcode = '55000';
  end if;
  
  -- Domain-specific validation
  if v_u.domain = 'school_fee' then
    if not public.is_platform_admin() and not public.has_permission(v_u.school_id, 'finance.record_payment') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
    
    -- ENHANCED: Validate payment belongs to correct invoice and matches amount/currency
    if p_resolution = 'applied' then
      if p_payment_id is null then
        raise exception 'Provide the confirmed payment recorded for this charge' using errcode = '22023';
      end if;
      
      select * into v_payment from public.payments 
        where id = p_payment_id 
          and school_id = v_u.school_id 
          and status = 'confirmed'
        for update;
        
      if not found then
        raise exception 'Payment not found or not confirmed' using errcode = 'P0002';
      end if;
      
      -- Payments and invoices are related through payment_allocations (payments
      -- deliberately have no invoice_id because one payment can cover several
      -- invoices). First establish invoice ownership; amount/currency diagnostics
      -- below remain precise rather than being masked as an ownership error.
      if not exists (
        select 1 from public.payment_allocations a
         where a.school_id = v_u.school_id
           and a.payment_id = p_payment_id
           and a.invoice_id = v_u.invoice_id
      ) then
        raise exception 'Payment does not belong to this invoice' using errcode = '22023';
      end if;
      
      -- Validate amount matches
      if v_payment.amount <> v_u.amount then
        raise exception 'Payment amount does not match unmatched payment amount' using errcode = '22023';
      end if;
      
      -- Validate currency matches
      if v_payment.currency <> v_u.currency then
        raise exception 'Payment currency does not match unmatched payment currency' using errcode = '22023';
      end if;

      if (select coalesce(sum(a.amount), 0) from public.payment_allocations a
           where a.school_id = v_u.school_id
             and a.payment_id = p_payment_id
             and a.invoice_id = v_u.invoice_id) <> v_u.amount then
        raise exception 'Payment allocation does not match unmatched payment amount' using errcode = '22023';
      end if;
      
      -- Prevent double-resolution: ensure payment not already used
      if exists (
        select 1 from public.unmatched_payments 
        where resolved_payment_id = p_payment_id 
          and id <> p_id
          and status = 'applied'
      ) then
        raise exception 'This payment has already been used to resolve another unmatched transaction' using errcode = '22023';
      end if;
    end if;
  else
    -- Platform subscription domain
    if not public.is_platform_admin() then
      raise exception 'Platform administrator access required' using errcode = '42501';
    end if;
    
    if p_resolution = 'applied' then
      raise exception 'Use apply_unmatched_platform_payment for platform payments' using errcode = '22023';
    end if;
  end if;
  
  -- Update resolution
  update public.unmatched_payments
     set status = p_resolution, 
         resolved_by = auth.uid(), 
         resolved_at = now(),
         resolution_note = btrim(p_note), 
         resolved_payment_id = case when p_resolution = 'applied' then p_payment_id end
   where id = p_id;
   
  -- Audit log
  perform public.write_audit(v_u.school_id, 'payments.unmatched_resolved', 'unmatched_payments', p_id::text,
    jsonb_build_object('resolution', p_resolution, 'domain', v_u.domain, 'order', v_u.order_id));
    
  return jsonb_build_object('status', p_resolution);
end $$;

revoke all on function public.resolve_unmatched_payment(uuid, text, text, uuid) from public, anon;
grant execute on function public.resolve_unmatched_payment(uuid, text, text, uuid) to authenticated;

-- ============================================================================
-- PHASE 11: Apply Unmatched Platform Payment
-- ============================================================================

create or replace function public.apply_unmatched_platform_payment(p_id uuid, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare 
  v_u public.unmatched_payments%rowtype; 
  v_payment uuid;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  
  if char_length(btrim(coalesce(p_note, ''))) < 5 then
    raise exception 'A note of at least 5 characters is required' using errcode = '22023';
  end if;
  
  select * into v_u from public.unmatched_payments
    where id = p_id and domain = 'platform_subscription' for update;
    
  if not found then 
    raise exception 'Unmatched platform payment not found' using errcode = 'P0002'; 
  end if;
  
  if v_u.status <> 'pending_review' then 
    raise exception 'Already resolved' using errcode = '55000'; 
  end if;
  
  if v_u.invoice_id is null then 
    raise exception 'No invoice to apply to' using errcode = '22023'; 
  end if;
  
  -- Apply payment (raises P0001 when invoice is no longer open)
  v_payment := public._platform_apply_payment(
    v_u.school_id, v_u.invoice_id, null, v_u.amount, v_u.currency,
    v_u.gateway_reference, v_u.gateway_transid, auth.uid(), 'late:' || v_u.order_id);
    
  update public.unmatched_payments
     set status = 'applied', 
         resolved_by = auth.uid(), 
         resolved_at = now(),
         resolution_note = btrim(p_note), 
         resolved_payment_id = v_payment
   where id = p_id;
   
  perform public.write_audit(v_u.school_id, 'payments.unmatched_applied', 'unmatched_payments', p_id::text,
    jsonb_build_object('order', v_u.order_id));
    
  return jsonb_build_object('status', 'applied', 'payment_id', v_payment);
end $$;

revoke all on function public.apply_unmatched_platform_payment(uuid, text) from public, anon;
grant execute on function public.apply_unmatched_platform_payment(uuid, text) to authenticated;

-- ============================================================================
-- PHASE 12: Close Direct Write Paths
-- ============================================================================

drop policy if exists pco_write on public.platform_checkout_orders;
revoke insert, update, delete on public.platform_checkout_orders from authenticated;
revoke insert, update, delete on public.platform_subscription_payments from authenticated;
revoke insert, update, delete on public.platform_receipts from authenticated;
revoke insert, update, delete on public.platform_checkout_events from authenticated;

-- ============================================================================
-- PHASE 13: Staff Cancellation of School-Fee Order
-- ============================================================================

create or replace function public.cancel_gateway_order(p_school uuid, p_order text, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  if auth.uid() is null then 
    raise exception 'Authentication required' using errcode = '28000'; 
  end if;
  
  if not public.is_platform_admin() and not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  
  update public.gateway_orders
     set status = 'cancelled', 
         closed_at = now(),
         close_reason = left(coalesce(nullif(btrim(p_reason), ''), 'staff-cancelled'), 300)
   where school_id = p_school 
     and order_id = p_order 
     and status in ('pending', 'processing')
  returning status into v_status;
  
  if v_status is null then
    raise exception 'Order is not open' using errcode = '55000';
  end if;
  
  perform public.write_audit(p_school, 'payments.gateway_order_cancelled', 'gateway_orders', p_order,
    jsonb_build_object('reason', p_reason, 'policy', 'late_payment_review'));
    
  return jsonb_build_object('status', v_status);
end $$;

revoke all on function public.cancel_gateway_order(uuid, text, text) from public, anon;
grant execute on function public.cancel_gateway_order(uuid, text, text) to authenticated;

-- ============================================================================
-- PHASE 14: Create Platform Checkout
--
-- Identical to the 000014 definition (which this file previously regressed):
-- a new order is seeded into the server-side reconciliation queue
-- (window_ends_at + next_check_at) so a payment is never lost if the browser
-- closes.  A school may START a checkout for its own invoice; it can never
-- mark it paid (see PHASE 15).
-- ============================================================================

-- Drop existing version to change signature
drop function if exists public.create_platform_checkout(uuid, uuid, text);

create or replace function public.create_platform_checkout(
  p_school uuid,
  p_invoice uuid,
  p_mno_provider text
) returns table (order_id text, public_token text, reused boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_new_order text;
  v_new_token text;
  v_existing record;
  v_enabled text;
begin
  -- Check kill switch
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled is distinct from 'on' then
    raise exception 'Platform payments are disabled' using errcode = '55000';
  end if;

  -- Authorization check
  if not public.is_platform_admin()
     and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  -- Validate provider
  if p_mno_provider is null or p_mno_provider not in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa') then
    raise exception 'Invalid MNO provider' using errcode = '22023';
  end if;

  -- Validate invoice
  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then
    raise exception 'Invoice not found' using errcode = 'P0002';
  end if;

  -- Advisory lock per invoice (concurrency safety)
  perform pg_advisory_xact_lock(hashtextextended('platform-checkout:' || p_invoice::text, 0));

  -- Idempotency: check for existing pending/processing order
  select pco.order_id, pco.public_token into v_existing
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

  -- Create new order and seed the reconciliation queue
  v_new_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_new_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by,
     window_ends_at, next_check_at)
  values (p_school, p_invoice, v_new_order, v_new_token, v_inv.total_amount, v_inv.currency, p_mno_provider,
          auth.uid(), now() + interval '30 minutes', now() + interval '45 seconds');

  order_id := v_new_order;
  public_token := v_new_token;
  reused := false;
  return next;
end $$;

revoke all on function public.create_platform_checkout(uuid, uuid, text) from public, anon;
grant execute on function public.create_platform_checkout(uuid, uuid, text) to authenticated;

-- ============================================================================
-- PHASE 15: Record Platform Payment (manual / bank transfer)
--
-- Identical to the 000014 definition (which this file previously regressed).
-- SEPARATION OF DUTIES: only a PLATFORM ADMINISTRATOR may record a manual
-- platform payment.  The earlier version also accepted a school member with
-- settings.manage, which let a school mark its own SaaS invoice as paid and
-- extend its own subscription.  Mobile money can only be settled through the
-- provider-verified token path (PHASE 8).
-- ============================================================================

create or replace function public.record_platform_payment(
  p_school uuid,
  p_invoice uuid,
  p_amount numeric,
  p_method text,
  p_reference text,
  p_idempotency_key text,
  p_payer_name text default null,
  p_order_id text default null,
  p_provider_ref text default null,
  p_transid text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.platform_subscription_invoices%rowtype;
  v_payment uuid;
  v_caller uuid;
  v_existing record;
  v_order public.platform_checkout_orders%rowtype;
begin
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if not public.is_platform_admin() then
    raise exception 'Only a platform administrator can record manual platform payments' using errcode = '42501';
  end if;
  if p_method not in ('bank_transfer', 'manual') then
    raise exception 'Method not allowed. Mobile money settles through the verified path.' using errcode = '22023';
  end if;

  -- ENHANCED IDEMPOTENCY: a reused key must describe the same payment.
  select id, school_id, invoice_id, amount, method into v_existing
    from public.platform_subscription_payments
    where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.school_id <> p_school
       or v_existing.invoice_id <> p_invoice
       or v_existing.amount <> p_amount
       or v_existing.method <> p_method then
      raise exception 'Idempotency key collision: request does not match original payment' using errcode = '22023';
    end if;
    return v_existing.id;
  end if;

  -- Order validation (if provided): must belong to this school + invoice and
  -- must not already be settled (it would then be settled twice).
  if p_order_id is not null then
    select * into v_order from public.platform_checkout_orders
      where order_id = p_order_id and school_id = p_school and invoice_id = p_invoice for update;
    if not found then
      raise exception 'Order does not match school and invoice' using errcode = '42501';
    end if;
    if v_order.status not in ('pending', 'processing', 'expired', 'cancelled', 'failed') then
      raise exception 'Order is already settled' using errcode = '55000';
    end if;
  end if;

  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' for update;
  if not found then
    raise exception 'Invoice not found' using errcode = 'P0002';
  end if;
  if p_amount <> v_inv.total_amount then
    raise exception 'Amount mismatch' using errcode = '22023';
  end if;

  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference,
     gateway_transid, payer_name, idempotency_key, order_id, recorded_by)
  values (p_school, p_invoice, p_amount, v_inv.currency, p_method,
          coalesce(p_provider_ref, p_reference), p_transid, p_payer_name,
          p_idempotency_key, null, v_caller)
  returning id into v_payment;

  insert into public.platform_receipts
    (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment,
          'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0'),
          p_amount, v_inv.currency, now(), v_caller);

  update public.platform_subscription_invoices
    set status = 'paid', paid_at = now()
    where id = p_invoice;

  -- A still-open checkout for this invoice is now moot: close it so it cannot
  -- be paid a second time through the gateway.
  update public.platform_checkout_orders
     set status = 'cancelled', closed_at = now(), close_reason = 'invoice-paid-manually', next_check_at = null
   where invoice_id = p_invoice and status in ('pending', 'processing');

  update public.school_subscriptions
     set status = 'active', renews_on = v_inv.period_end + 1, billing_cycle = v_inv.billing_cycle,
         changed_at = now(), changed_by = v_caller
   where school_id = p_school;

  return v_payment;
end $$;

revoke all on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) from public, anon;
grant execute on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) to authenticated;

-- ============================================================================
-- END OF CONSOLIDATED MIGRATION
-- ============================================================================
