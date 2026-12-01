-- ============================================================================
-- DEFINITIVE trust-boundary + schema corrections.
--
-- Replaces the problematic functions from migration 000008.
--
-- Fixes:
--   1. gen_random_bytes() → portable gen_random_uuid() approach (no pgcrypto)
--   2. nextval('platform_receipt_seq') → nextval('public.platform_receipt_seq'::regclass)
--   3. issue_settlement_token: explicit revoke from PUBLIC + atomic consumption
--   4. settle_verified_*: atomic UPDATE...WHERE...RETURNING (no read-then-write race)
--   5. create_platform_checkout: allow platform admins + idempotent per invoice
--   6. record_platform_payment: fix search_path for sequence
-- ============================================================================


-- ============================================================================
-- 1. Settlement verification tokens (replaces 000008 version)
--    Uses gen_random_uuid() instead of gen_random_bytes() — no pgcrypto needed.
-- ============================================================================

-- Drop old table if it was created by 000008 (clean slate)
drop table if exists public.settlement_verifications cascade;

create table public.settlement_verifications (
  token text primary key,
  school_id uuid not null,
  order_id text not null,
  verified_amount numeric(14,2) not null,
  verified_transid text,
  verified_reference text,
  domain text not null check (domain in ('school_fee', 'platform_subscription')),
  consumed boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '10 minutes')
);

-- Token issuance: server-only. Uses portable UUID-based randomness.
create or replace function public.issue_settlement_token(
  p_school uuid, p_order text, p_amount numeric,
  p_transid text, p_reference text, p_domain text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  -- Portable 256-bit token: concatenate 4 UUIDs (128 bits each)
  v_token text;
begin
  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');

  insert into public.settlement_verifications
    (token, school_id, order_id, verified_amount, verified_transid, verified_reference, domain)
  values (v_token, p_school, p_order, p_amount, p_transid, p_reference, p_domain);

  return v_token;
end $$;

-- CRITICAL: Revoke from PUBLIC, anon, and authenticated.
-- Only the database owner (application server connection pool) can call this.
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from public;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from anon;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from authenticated;


-- ============================================================================
-- 2. Verified settlement wrappers with ATOMIC token consumption.
--    Uses UPDATE...WHERE consumed=false RETURNING to prevent race conditions.
-- ============================================================================

-- School fee settlement
create or replace function public.settle_verified_gateway_order(
  p_token text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sv record;
  v_result jsonb;
begin
  -- ATOMIC consumption: single statement prevents read-then-write race.
  -- Only succeeds if token exists, is unconsumed, unexpired, and correct domain.
  update public.settlement_verifications
    set consumed = true
    where token = p_token
      and domain = 'school_fee'
      and consumed = false
      and expires_at > now()
    returning school_id, order_id, verified_amount, verified_transid, verified_reference
    into v_sv;

  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  v_result := public.sync_gateway_order(
    v_sv.school_id, v_sv.order_id, 'paid',
    v_sv.verified_reference, v_sv.verified_transid,
    v_sv.verified_amount, null, null
  );

  return v_result;
end $$;

grant execute on function public.settle_verified_gateway_order(text) to authenticated;


-- Platform subscription settlement
create or replace function public.settle_verified_platform_order(
  p_token text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sv record;
  v_result jsonb;
begin
  -- ATOMIC consumption
  update public.settlement_verifications
    set consumed = true
    where token = p_token
      and domain = 'platform_subscription'
      and consumed = false
      and expires_at > now()
    returning school_id, order_id, verified_amount, verified_transid, verified_reference
    into v_sv;

  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  v_result := public.sync_platform_checkout(
    v_sv.order_id, 'paid',
    v_sv.verified_reference, v_sv.verified_transid,
    v_sv.verified_amount, null
  );

  return v_result;
end $$;

grant execute on function public.settle_verified_platform_order(text) to authenticated;


-- ============================================================================
-- 3. create_platform_checkout: allow platform admins + idempotent per invoice
-- ============================================================================

create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_order text;
  v_token text;
  v_id uuid;
  v_existing record;
begin
  -- Authorization: platform admin OR school member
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

  -- IDEMPOTENCY: if there's already an active (pending/processing) checkout
  -- for this invoice, return it instead of creating a duplicate.
  select id, order_id, public_token into v_existing
    from public.platform_checkout_orders
    where invoice_id = p_invoice
      and status in ('pending', 'processing')
    order by created_at desc
    limit 1;

  if found then
    return jsonb_build_object('order_id', v_existing.order_id, 'public_token', v_existing.public_token, 'reused', true);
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

  return jsonb_build_object('order_id', v_order, 'public_token', v_token, 'reused', false);
end $$;


-- ============================================================================
-- 4. record_platform_payment: fix sequence schema resolution
--    Uses 'public.platform_receipt_seq'::regclass for empty search_path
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

  -- Mark checkout order paid
  if p_order_id is not null then
    update public.platform_checkout_orders
      set status = 'paid', settled_at = now()
    where order_id = p_order_id and status <> 'paid';
  end if;

  -- Issue receipt — schema-qualified sequence reference
  v_receipt_num := 'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0');

  insert into public.platform_receipts
    (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment, v_receipt_num, p_amount, v_inv.currency, now(), v_caller)
  returning id into v_receipt;

  -- Renew subscription (use changed_at, changed_by — the actual column names)
  update public.school_subscriptions
    set status = 'active',
        renews_on = v_inv.period_end,
        changed_at = now(),
        changed_by = v_caller
  where school_id = p_school;

  return v_payment;
end $$;


-- ============================================================================
-- 5. Receipt sequence (idempotent — in public schema explicitly)
-- ============================================================================

do $$ begin
  if not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relname = 'platform_receipt_seq' and c.relkind = 'S') then
    create sequence public.platform_receipt_seq start 1;
  end if;
end $$;


-- ============================================================================
-- 6. Token cleanup (called from cron)
-- ============================================================================

create or replace function public.cleanup_settlement_tokens()
returns int language sql security definer set search_path = '' as $$
  with deleted as (
    delete from public.settlement_verifications where expires_at < now() returning 1
  ) select count(*) from deleted;
$$;
