-- Operational trust boundaries for provider callbacks, checkout initiation,
-- reconciliation event logging, and storage-maintenance audit records.
--
-- Application users cannot write payment order/event tables directly.  Each
-- SECURITY DEFINER entry point below validates its caller and allows only the
-- narrow state transition required by that workflow.

-- ------------------------------------------------------------------------- roles
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'maintenance_service') then
    create role maintenance_service nologin noinherit;
  end if;
end $$;
do $$ begin
  execute format('grant maintenance_service to %I', current_user);
exception when duplicate_object then null;
end $$;

-- Converge installations that had already recorded the superseded 000012/000015
-- definitions. Verification tokens are ephemeral and safe to invalidate during
-- deployment; no invoice/payment/receipt history is removed.
delete from public.settlement_verifications;
alter table public.settlement_verifications
  add column if not exists verified_currency char(3),
  add column if not exists consumed_at timestamptz,
  add column if not exists issued_by name not null default current_user;
alter table public.settlement_verifications
  alter column verified_currency type char(3) using upper(btrim(verified_currency))::char(3),
  alter column verified_currency set not null;
alter table public.platform_checkout_orders add column if not exists next_check_at timestamptz;

-- ------------------------------------------------------- school order status
create or replace function public.record_gateway_verification_result(
  p_school uuid,
  p_order text,
  p_outcome text,
  p_provider_status text default null,
  p_error text default null
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_changed boolean;
begin
  if p_outcome not in ('failed', 'pending') then
    raise exception 'Invalid verification outcome' using errcode = '22023';
  end if;

  if p_outcome = 'failed' then
    update public.gateway_orders
       set status = 'failed', closed_at = now(),
           close_reason = left(coalesce(nullif(btrim(p_error), ''), 'gateway-failed'), 200),
           last_checked_at = now()
     where school_id = p_school and order_id = p_order
       and status in ('pending', 'processing');
  else
    update public.gateway_orders
       set last_checked_at = now()
     where school_id = p_school and order_id = p_order
       and status in ('pending', 'processing');
  end if;
  v_changed := found;

  insert into public.gateway_events (school_id, order_id, kind, payload, result)
  values (p_school, p_order, 'sync',
          jsonb_build_object('provider_status', left(coalesce(p_provider_status, ''), 100)),
          p_outcome);
  return v_changed;
end $$;
revoke all on function public.record_gateway_verification_result(uuid,text,text,text,text) from public, anon, authenticated;
grant execute on function public.record_gateway_verification_result(uuid,text,text,text,text) to settlement_service;

-- The settlement worker needs an authenticated platform-operator identity so
-- the verified wrapper can execute its internal authorization checks. The raw
-- platform_admins table remains unreadable to application roles.
create or replace function public.platform_settlement_actor()
returns uuid language sql security definer set search_path = '' stable as $$
  select user_id from public.platform_admins order by created_at limit 1
$$;
revoke all on function public.platform_settlement_actor() from public, anon, authenticated;
grant execute on function public.platform_settlement_actor() to settlement_service;

create or replace function public.platform_automation_actor()
returns uuid language sql security definer set search_path = '' stable as $$
  select user_id from public.platform_admins order by created_at limit 1
$$;
revoke all on function public.platform_automation_actor() from public, anon, authenticated, settlement_service;
grant execute on function public.platform_automation_actor() to maintenance_service;

-- An authenticated finance user may close only an order they initiated when
-- the checkout API explicitly rejects it. This cannot create a payment.
create or replace function public.record_gateway_checkout_rejection(
  p_school uuid, p_order text, p_reason text
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.gateway_orders
     set status='failed', closed_at=now(), last_checked_at=now(),
         close_reason=left(coalesce(nullif(btrim(p_reason),''),'checkout-rejected'),200)
   where school_id=p_school and order_id=p_order and initiated_by=auth.uid()
     and status in ('pending','processing');
  if found then
    insert into public.gateway_events(school_id,order_id,kind,payload,result)
    values(p_school,p_order,'create','{}'::jsonb,'checkout-rejected');
    return true;
  end if;
  return false;
end $$;
revoke all on function public.record_gateway_checkout_rejection(uuid,text,text) from public,anon;
grant execute on function public.record_gateway_checkout_rejection(uuid,text,text) to authenticated;

-- ------------------------------------------- platform checkout provider call
create or replace function public.record_platform_checkout_attempt(
  p_order text,
  p_outcome text,
  p_gateway_transid text default null,
  p_reason text default null,
  p_payload jsonb default '{}'::jsonb
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_o public.platform_checkout_orders%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if p_outcome not in ('initiated', 'rejected', 'uncertain') then
    raise exception 'Invalid checkout outcome' using errcode = '22023';
  end if;

  select * into v_o from public.platform_checkout_orders where order_id = p_order for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if not public.is_platform_admin()
     and not (v_o.initiated_by = auth.uid()
              and public.is_school_member(v_o.school_id)
              and public.has_permission(v_o.school_id, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if v_o.status not in ('pending', 'processing') then
    return false;
  end if;

  if p_outcome = 'initiated' then
    if nullif(btrim(p_gateway_transid), '') is not null then
      update public.platform_checkout_orders
         set gateway_transid = btrim(p_gateway_transid), status = 'processing',
             last_checked_at = now()
       where id = v_o.id;
    else
      update public.platform_checkout_orders set last_checked_at = now() where id = v_o.id;
    end if;
  elsif p_outcome = 'rejected' then
    update public.platform_checkout_orders
       set status = 'failed', closed_at = now(), next_check_at = null,
           close_reason = left(coalesce(nullif(btrim(p_reason), ''), 'mno-rejected'), 200),
           last_checked_at = now()
     where id = v_o.id;
  else
    -- An ambiguous transport failure MUST remain reconcilable.
    update public.platform_checkout_orders
       set last_checked_at = now(), next_check_at = least(coalesce(next_check_at, now()), now() + interval '45 seconds')
     where id = v_o.id;
  end if;

  insert into public.platform_checkout_events (order_id, kind, payload, result)
  values (p_order, 'checkout', coalesce(p_payload, '{}'::jsonb), p_outcome);
  return true;
end $$;
revoke all on function public.record_platform_checkout_attempt(text,text,text,text,jsonb) from public, anon;
grant execute on function public.record_platform_checkout_attempt(text,text,text,text,jsonb) to authenticated;

-- Reconciliation workers may append redacted operational events but cannot
-- write the event table directly.
create or replace function public.log_platform_checkout_event(
  p_order text, p_kind text, p_payload jsonb, p_result text
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_kind not in ('webhook', 'sync', 'error') then
    raise exception 'Invalid event kind' using errcode = '22023';
  end if;
  if not exists (select 1 from public.platform_checkout_orders where order_id = p_order) then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;
  insert into public.platform_checkout_events (order_id, kind, payload, result)
  values (p_order, p_kind, coalesce(p_payload, '{}'::jsonb), left(coalesce(p_result, ''), 100));
end $$;
revoke all on function public.log_platform_checkout_event(text,text,jsonb,text) from public, anon, authenticated;
grant execute on function public.log_platform_checkout_event(text,text,jsonb,text) to settlement_service;

-- --------------------------------------------------- shared auth rate limit
-- Supabase owns the auth schema, so application-owned throttle state belongs
-- in public and is reachable only through maintenance_service functions.
create table if not exists public.auth_login_attempts (
  key_hash text primary key,
  attempts integer not null check (attempts > 0),
  first_at timestamptz not null default now()
);
alter table public.auth_login_attempts enable row level security;
revoke all on public.auth_login_attempts from public, anon, authenticated;

create or replace function public.auth_login_is_blocked(p_key_hash text, p_max integer, p_window_seconds integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v public.auth_login_attempts%rowtype;
begin
  if p_max not between 1 and 100 or p_window_seconds not between 60 and 86400 then
    raise exception 'Invalid throttle settings' using errcode = '22023';
  end if;
  select * into v from public.auth_login_attempts where key_hash=p_key_hash for update;
  if not found then return false; end if;
  if v.first_at <= now() - make_interval(secs => p_window_seconds) then
    delete from public.auth_login_attempts where key_hash=p_key_hash;
    return false;
  end if;
  return v.attempts >= p_max;
end $$;

create or replace function public.auth_login_record_failure(p_key_hash text, p_window_seconds integer)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.auth_login_attempts(key_hash,attempts,first_at) values(p_key_hash,1,now())
  on conflict(key_hash) do update set
    attempts = case when public.auth_login_attempts.first_at <= now()-make_interval(secs=>p_window_seconds)
                    then 1 else public.auth_login_attempts.attempts+1 end,
    first_at = case when public.auth_login_attempts.first_at <= now()-make_interval(secs=>p_window_seconds)
                    then now() else public.auth_login_attempts.first_at end;
end $$;

create or replace function public.auth_login_clear(p_key_hash text)
returns void language sql security definer set search_path = '' as $$
  delete from public.auth_login_attempts where key_hash=p_key_hash
$$;

revoke all on function public.auth_login_is_blocked(text,integer,integer) from public,anon,authenticated;
revoke all on function public.auth_login_record_failure(text,integer) from public,anon,authenticated;
revoke all on function public.auth_login_clear(text) from public,anon,authenticated;
grant execute on function public.auth_login_is_blocked(text,integer,integer) to maintenance_service;
grant execute on function public.auth_login_record_failure(text,integer) to maintenance_service;
grant execute on function public.auth_login_clear(text) to maintenance_service;

-- --------------------------------------------------------- storage audit log
create table if not exists public.storage_cleanup_runs (
  id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  dry_run boolean not null,
  grace_hours integer not null check (grace_hours between 24 and 720),
  objects_scanned integer not null default 0 check (objects_scanned >= 0),
  references_found integer not null default 0 check (references_found >= 0),
  orphans_found integer not null default 0 check (orphans_found >= 0),
  objects_deleted integer not null default 0 check (objects_deleted >= 0),
  failures integer not null default 0 check (failures >= 0),
  status text not null default 'running' check (status in ('running','completed','partial','failed'))
);
alter table public.storage_cleanup_runs enable row level security;
revoke all on public.storage_cleanup_runs from public, anon, authenticated;

create or replace function public.record_storage_cleanup_run(
  p_run_id bigint,
  p_dry_run boolean,
  p_grace_hours integer,
  p_objects_scanned integer default 0,
  p_references_found integer default 0,
  p_orphans_found integer default 0,
  p_objects_deleted integer default 0,
  p_failures integer default 0,
  p_status text default 'running'
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  if p_grace_hours not between 24 and 720 then
    raise exception 'Grace period must be between 24 and 720 hours' using errcode = '22023';
  end if;
  if p_status not in ('running','completed','partial','failed') then
    raise exception 'Invalid cleanup status' using errcode = '22023';
  end if;
  if least(p_objects_scanned,p_references_found,p_orphans_found,p_objects_deleted,p_failures) < 0 then
    raise exception 'Cleanup counters cannot be negative' using errcode = '22023';
  end if;

  if p_run_id is null then
    insert into public.storage_cleanup_runs (dry_run, grace_hours)
    values (p_dry_run, p_grace_hours) returning id into v_id;
  else
    update public.storage_cleanup_runs
       set completed_at = case when p_status = 'running' then null else now() end,
           objects_scanned = p_objects_scanned,
           references_found = p_references_found,
           orphans_found = p_orphans_found,
           objects_deleted = p_objects_deleted,
           failures = p_failures,
           status = p_status
     where id = p_run_id
     returning id into v_id;
    if v_id is null then raise exception 'Cleanup run not found' using errcode = 'P0002'; end if;
  end if;
  return v_id;
end $$;
revoke all on function public.record_storage_cleanup_run(bigint,boolean,integer,integer,integer,integer,integer,integer,text) from public, anon, authenticated;
grant execute on function public.record_storage_cleanup_run(bigint,boolean,integer,integer,integer,integer,integer,integer,text) to maintenance_service;

-- -------------------------------------------------------------------------
-- Forward convergence of financial functions that were corrected in 000015.
-- Re-declaration here is intentional: installations that had already recorded
-- the former 000015 must receive the fixes without rewriting migration history.
-- -------------------------------------------------------------------------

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
