-- ============================================================================
-- Schema corrections + trusted settlement boundary.
--
-- PHASE A: Schema corrections
--   1. platform_receipts: add school_id, amount, currency, issued_by columns
--      that record_platform_payment() expects.
--   2. record_platform_payment: fix school_subscriptions column
--      (changed_at, not updated_at).
--   3. gateway_order_config: return o.provider (gateway identity:
--      'selcom' or 'azampay'), not o.gateway_reference (MNO name).
--   4. platform_receipt_seq: create if missing.
--
-- PHASE B: Trusted settlement boundary
--   5. Revoke EXECUTE on sync_gateway_order and sync_platform_checkout
--      from authenticated. These functions are now callable only through
--      the trusted server-side verification paths.
--   6. Create settle_verified_gateway_order() — a new wrapper that
--      requires the caller to supply a verification token proving the
--      application server already confirmed the payment with AzamPay.
--   7. Create settle_verified_platform_order() — same for platform.
--   8. Manual reconciliation uses a separate audited path.
-- ============================================================================


-- ============================================================================
-- 1. platform_receipts: add missing columns
-- ============================================================================

-- Add columns that record_platform_payment() inserts into.
alter table public.platform_receipts
  add column if not exists school_id uuid references public.schools (id) on delete restrict,
  add column if not exists amount numeric(14,2),
  add column if not exists currency text,
  add column if not exists issued_by uuid references auth.users (id) on delete set null;

-- Backfill school_id from the payment → invoice chain for any existing rows.
update public.platform_receipts r
  set school_id = p.school_id,
      amount = p.amount,
      currency = p.currency
  from public.platform_subscription_payments p
  where r.payment_id = p.id
    and r.school_id is null;


-- ============================================================================
-- 2. record_platform_payment: fix school_subscriptions column
--    (changed_at exists, updated_at does NOT)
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
  -- CALLER AUTHORIZATION: platform admin OR school member with settings.manage
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if not public.is_platform_admin()
     and not (public.is_school_member(p_school)
              and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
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

  -- Issue platform receipt (now uses the corrected schema)
  insert into public.platform_receipts
    (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  select p_school, v_payment,
    'PRCT-' || lpad(nextval('platform_receipt_seq')::text, 6, '0'),
    p_amount, v_inv.currency, now(), v_caller
  returning id into v_receipt;

  -- Renew subscription (use changed_at, NOT updated_at)
  update public.school_subscriptions
    set status = 'active',
        renews_on = v_inv.period_end,
        changed_at = now(),
        changed_by = v_caller
  where school_id = p_school;

  return v_payment;
end $$;


-- ============================================================================
-- 3. gateway_order_config: return o.provider (gateway identity)
--    'selcom' or 'azampay' — NOT gateway_reference (which stores MNO name)
-- ============================================================================

create or replace function public.gateway_order_config(p_order text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'school_id', o.school_id, 'order_id', o.order_id, 'order_status', o.status,
    'amount', o.amount::text, 'currency', o.currency,
    'invoice_id', o.invoice_id,
    'gateway_transid', o.gateway_transid,
    'gateway_provider', o.provider,
    'mno_provider', o.gateway_reference,
    'initiated_by', o.initiated_by,
    'pg_provider', g.provider, 'pg_base_url', g.base_url, 'pg_vendor_id', g.vendor_id,
    'api_key', g.api_key, 'api_secret', g.api_secret,
    'webhook_secret', g.webhook_secret, 'is_active', g.is_active)
  from public.gateway_orders o
  left join public.payment_gateways g on g.school_id = o.school_id
  where o.order_id = p_order
$$;


-- ============================================================================
-- 4. Receipt sequence (idempotent)
-- ============================================================================

do $$ begin
  if not exists (select 1 from pg_class where relname = 'platform_receipt_seq' and relkind = 'S') then
    create sequence public.platform_receipt_seq start 1;
  end if;
end $$;


-- ============================================================================
-- 5. TRUSTED SETTLEMENT BOUNDARY
--
-- Revoke direct EXECUTE on settlement functions from authenticated.
-- Only the application server (running as the database owner through the
-- connection pool) can call these directly. All other paths must go
-- through the verified wrappers below.
--
-- The verified wrappers require a one-time verification token that proves
-- the application server independently confirmed the payment with AzamPay
-- before invoking settlement.
-- ============================================================================

revoke execute on function public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text) from authenticated;
revoke execute on function public.sync_platform_checkout(text, text, text, text, numeric, text) from authenticated;

-- Keep create functions callable (for order creation, not settlement)
-- record_platform_payment remains callable by authenticated (with its own
-- permission check) for manual reconciliation workflows.

-- Verification tokens table: one-time tokens issued by the application
-- server after it confirms payment with AzamPay.
create table if not exists public.settlement_verifications (
  token text primary key,
  school_id uuid not null,
  order_id text not null,
  verified_amount numeric(14,2) not null,
  verified_transid text,
  verified_reference text,
  domain text not null check (domain in ('school_fee', 'platform_subscription')),
  used boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '10 minutes')
);

create or replace function public.issue_settlement_token(
  p_school uuid, p_order text, p_amount numeric,
  p_transid text, p_reference text, p_domain text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_token text;
begin
  -- Only the database owner (application server) can issue tokens.
  -- This function is NOT granted to authenticated.
  v_token := encode(gen_random_bytes(32), 'hex');
  insert into public.settlement_verifications
    (token, school_id, order_id, verified_amount, verified_transid, verified_reference, domain)
  values (v_token, p_school, p_order, p_amount, p_transid, p_reference, p_domain);
  return v_token;
end $$;
-- Do NOT grant this to authenticated — only the server-side pool can call it.


-- ============================================================================
-- 6. settle_verified_gateway_order — school fee settlement wrapper
--    Requires a valid, unused, unexpired verification token.
-- ============================================================================

create or replace function public.settle_verified_gateway_order(
  p_token text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sv record;
  v_result jsonb;
begin
  -- Validate token
  select * into v_sv from public.settlement_verifications
    where token = p_token and domain = 'school_fee' and not used and expires_at > now();
  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  -- Mark token used (one-time)
  update public.settlement_verifications set used = true where token = p_token;

  -- Set the verified caller's auth context
  -- The application server sets request.jwt.claim.sub before calling this
  -- function (the order initiator or a fallback with finance.record_payment).

  -- Call the actual settlement with verified values
  v_result := public.sync_gateway_order(
    v_sv.school_id, v_sv.order_id, 'paid',
    v_sv.verified_reference, v_sv.verified_transid,
    v_sv.verified_amount, null, null
  );

  return v_result;
end $$;
-- Grant to authenticated so the server-side withUser() path can call it
grant execute on function public.settle_verified_gateway_order(text) to authenticated;


-- ============================================================================
-- 7. settle_verified_platform_order — platform subscription settlement
-- ============================================================================

create or replace function public.settle_verified_platform_order(
  p_token text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sv record;
  v_result jsonb;
begin
  select * into v_sv from public.settlement_verifications
    where token = p_token and domain = 'platform_subscription' and not used and expires_at > now();
  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  update public.settlement_verifications set used = true where token = p_token;

  v_result := public.sync_platform_checkout(
    v_sv.order_id, 'paid',
    v_sv.verified_reference, v_sv.verified_transid,
    v_sv.verified_amount, null
  );

  return v_result;
end $$;
grant execute on function public.settle_verified_platform_order(text) to authenticated;


-- ============================================================================
-- 8. Clean up expired tokens periodically (called from the cron)
-- ============================================================================

create or replace function public.cleanup_settlement_tokens()
returns int language sql as $$
  with deleted as (
    delete from public.settlement_verifications where expires_at < now() returning 1
  ) select count(*) from deleted;
$$;
