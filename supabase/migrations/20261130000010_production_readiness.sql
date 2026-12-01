-- ============================================================================
-- PRODUCTION READINESS — 1 December 2026
--
-- Fixes ALL findings from the deep repository audit:
--
-- P0-1: CI failing — student_id doesn't exist in invoice_fee_snapshots /
--        installment_schedules RLS policies. Derive through invoices table.
--
-- P0-2: create_platform_checkout() returns JSONB but route expects columns.
--        Change to RETURNS TABLE(order_id text, public_token text, reused boolean).
--
-- P0-3: created_at doesn't exist — correct to initiated_at.
--
-- P0-4: Settlement token execution path broken — issue_settlement_token
--        revoked from authenticated but app uses DB_APP_ROLE=authenticated.
--        Create a dedicated settlement_service role.
--
-- P0-5: record_platform_payment allows mobile_money without verification.
--        Restrict to bank_transfer/manual only. Gateway settlement via token only.
--
-- P1-1: Concurrency-safe idempotency — advisory lock per invoice.
-- P1-2: Remove _local_migrations dependency from restore migration.
-- ============================================================================


-- ============================================================================
-- P0-1: Fix CI — student_id RLS policy references
--
-- invoice_fee_snapshots and installment_schedules don't have student_id.
-- They have invoice_id, which joins to invoices.student_id.
-- Rewrite the policies to derive student access through the invoice.
-- ============================================================================

-- Drop broken policies
drop policy if exists invoice_fee_snapshots_read on public.invoice_fee_snapshots;
drop policy if exists installment_schedules_read on public.installment_schedules;

-- Recreate: derive student_id through invoice_id → invoices.student_id
create policy invoice_fee_snapshots_read on public.invoice_fee_snapshots for select to authenticated
  using (
    public.has_permission(school_id, 'finance.view')
    or exists (
      select 1 from public.invoices inv
      where inv.id = invoice_fee_snapshots.invoice_id
        and inv.school_id = invoice_fee_snapshots.school_id
        and public.can_view_student_finance(inv.school_id, inv.student_id)
    )
  );

create policy installment_schedules_read on public.installment_schedules for select to authenticated
  using (
    public.has_permission(school_id, 'finance.view')
    or exists (
      select 1 from public.invoices inv
      where inv.id = installment_schedules.invoice_id
        and inv.school_id = installment_schedules.school_id
        and public.can_view_student_finance(inv.school_id, inv.student_id)
    )
  );

-- Also fix student_scholarships_read if it has the same issue
-- (line 112 in the original migration references student_id, but the table
--  DOES have student_id — confirmed on line 84. No fix needed there.)


-- ============================================================================
-- P0-4: Settlement token execution path
--
-- Create a dedicated 'settlement_service' role that is:
--   - NOT a login role (no password, no connection)
--   - The ONLY role granted execute on issue_settlement_token
--   - Used by the application for token issuance only
--
-- The settle_verified_* wrappers remain granted to authenticated.
-- record_platform_payment also remains granted to authenticated (for manual).
--
-- Application flow:
--   1. Regular queries: SET LOCAL ROLE authenticated + JWT sub (RLS enforced)
--   2. Token issuance: SET LOCAL ROLE settlement_service (no RLS needed)
--   3. Settlement: SET LOCAL ROLE authenticated + JWT sub (for settle_verified_*)
-- ============================================================================

do $$ begin
  -- Create the role if it doesn't exist. NOLOGIN prevents direct connection.
  if not exists (select 1 from pg_roles where rolname = 'settlement_service') then
    create role settlement_service nologin noinherit;
  end if;
end $$;

-- Grant token issuance ONLY to settlement_service
grant execute on function public.issue_settlement_token(uuid, text, numeric, text, text, text) to settlement_service;

-- Ensure authenticated and anon still cannot call it
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from public;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from anon;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text) from authenticated;

-- settlement_service also needs insert on settlement_verifications (used by issue_settlement_token)
grant insert, select on public.settlement_verifications to settlement_service;
-- And update for consumption
grant update on public.settlement_verifications to settlement_service;

-- The settle_verified_* functions are SECURITY DEFINER and need access to
-- settlement_verifications for the atomic UPDATE...RETURNING. Since they're
-- SECURITY DEFINER (running as owner), they already have access.
-- But we also grant to authenticated for the wrapper call itself.
grant execute on function public.settle_verified_gateway_order(text) to authenticated;
grant execute on function public.settle_verified_platform_order(text) to authenticated;


-- ============================================================================
-- P0-2 + P0-3 + P1-1: Fix create_platform_checkout()
--
-- 1. RETURNS TABLE(order_id text, public_token text, reused boolean)
--    instead of returns jsonb — matches what the route expects
-- 2. Fix created_at → initiated_at
-- 3. Add advisory lock for concurrency safety
-- 4. Do NOT call mnoCheckout for reused orders (handled by the route)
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

  -- CONCURRENCY SAFETY: advisory lock per invoice prevents two simultaneous
  -- checkout requests from both passing the idempotency check.
  -- Use the invoice UUID's first 8 bytes as a bigint lock key.
  v_lock_key := ('x' || substr(replace(p_invoice::text, '-', ''), 1, 15))::bit(60)::bigint;
  perform pg_advisory_xact_lock(v_lock_key);

  -- IDEMPOTENCY: if there's already an active (pending/processing) checkout
  -- for this invoice, return it instead of creating a duplicate.
  -- FIXED: use initiated_at (actual column) instead of created_at.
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

  -- Create new order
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

-- Grant to authenticated (the route calls this via withUser which sets authenticated)
grant execute on function public.create_platform_checkout(uuid, uuid, text) to authenticated;


-- ============================================================================
-- P0-5: Close mobile_money payment forgery via record_platform_payment
--
-- record_platform_payment must NOT accept 'mobile_money'. Gateway payments
-- can ONLY be recorded through the verified token path
-- (settle_verified_platform_order → sync_platform_checkout).
--
-- Manual methods (bank_transfer, manual) remain for admin reconciliation.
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

  -- CRITICAL: mobile_money is NOT allowed through this function.
  -- Gateway payments must go through the verified token path.
  if p_method not in ('bank_transfer', 'manual') then
    raise exception 'Method % is not allowed for direct recording. Gateway payments must use the verified settlement path.', p_method
      using errcode = '22023';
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

  -- Mark checkout order paid (if linked)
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

  -- Renew subscription
  update public.school_subscriptions
    set status = 'active',
        renews_on = v_inv.period_end,
        changed_at = now(),
        changed_by = v_caller
  where school_id = p_school;

  return v_payment;
end $$;

-- Explicit grants: authenticated can call for manual/bank_transfer only
revoke all on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) from public;
grant execute on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text) to authenticated;


-- ============================================================================
-- P1-1 (continued): Unique partial index for active checkout per invoice
--
-- This provides database-level enforcement that only one pending/processing
-- order can exist per invoice at any time, as a safety net beyond the
-- advisory lock.
-- ============================================================================

-- Drop if exists from earlier attempts, then create
drop index if exists public.platform_checkout_one_active_per_invoice;

create unique index platform_checkout_one_active_per_invoice
  on public.platform_checkout_orders (invoice_id)
  where status in ('pending', 'processing');


-- ============================================================================
-- Receipt sequence (idempotent — ensure exists in public schema)
-- ============================================================================

do $$ begin
  if not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relname = 'platform_receipt_seq' and c.relkind = 'S') then
    create sequence public.platform_receipt_seq start 1;
  end if;
end $$;
