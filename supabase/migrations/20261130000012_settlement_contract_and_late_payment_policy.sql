-- ============================================================================
-- 000012  Settlement contract repair + explicit LATE-PAYMENT POLICY
--
-- Forward migration (never edits 000009/000011).  Fixes:
--
--  P0  settlement_verifications lacked verified_currency / consumed_at, so
--      settle_verified_platform_order() (000011) referenced missing columns.
--      The token contract is extended here: tokens now carry the verified
--      CURRENCY, are bound to a DOMAIN and to a real order, and are validated
--      at issue time AND at consumption time.
--  P0  Direct table grants on settlement_verifications are revoked; only the
--      SECURITY DEFINER functions touch it.
--  P1  Order-table write path is closed: members could previously UPDATE
--      platform_checkout_orders directly (pco_write policy + grants).
--  P1-8  LATE-PAYMENT POLICY (single source of truth, see docs/finance/
--      LATE_PAYMENT_POLICY.md):
--
--        A genuine successful provider charge that arrives for an order that is
--        already cancelled / expired / failed is NEVER silently settled and is
--        NEVER discarded.  It is recorded in public.unmatched_payments with
--        status 'pending_review' and requires staff action:
--           applied          -> staff recorded/applied it against the invoice
--           refund_required  -> money must be returned to the payer
--           dismissed        -> not a real receipt (e.g. test/duplicate)
--
--      A trigger makes this a database invariant: a closed order can never
--      move back to paid/pending/processing.
-- ============================================================================

-- 0. Columns the reconciliation worker (000014) and settlement both rely on ------
alter table public.platform_checkout_orders
  add column if not exists next_check_at timestamptz;

-- 1. Token schema --------------------------------------------------------------
delete from public.settlement_verifications;  -- ephemeral (10 min) rows only

alter table public.settlement_verifications
  add column if not exists verified_currency char(3),
  add column if not exists consumed_at timestamptz,
  add column if not exists issued_by name not null default current_user;

alter table public.settlement_verifications alter column verified_currency set not null;

alter table public.settlement_verifications
  drop constraint if exists settlement_verifications_currency_chk,
  drop constraint if exists settlement_verifications_domain_order_chk,
  drop constraint if exists settlement_verifications_amount_chk,
  drop constraint if exists settlement_verifications_consumed_chk;

alter table public.settlement_verifications
  add constraint settlement_verifications_currency_chk check (verified_currency ~ '^[A-Z]{3}$'),
  add constraint settlement_verifications_amount_chk check (verified_amount > 0),
  add constraint settlement_verifications_consumed_chk check (consumed = (consumed_at is not null)),
  add constraint settlement_verifications_domain_order_chk check (
    (domain = 'school_fee' and order_id ~ '^pay[0-9]{6}-[0-9a-z]{4,16}$')
    or (domain = 'platform_subscription' and order_id ~ '^sub[0-9]{6}-[0-9a-z]{4,16}$'));

alter table public.settlement_verifications enable row level security;
revoke all on public.settlement_verifications from public, anon, authenticated, settlement_service;
create index if not exists settlement_verifications_expiry_idx on public.settlement_verifications (expires_at);

-- 2. Late / mismatched payment review queue -------------------------------------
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
    'late_after_closure', 'amount_mismatch', 'currency_mismatch', 'invoice_not_open')),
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

-- 3. Database invariant: a closed order never re-opens or becomes paid ----------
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
create trigger guard_closed_gateway_order before update of status on public.gateway_orders
  for each row execute function public.guard_closed_order_status();
drop trigger if exists guard_closed_platform_order on public.platform_checkout_orders;
create trigger guard_closed_platform_order before update of status on public.platform_checkout_orders
  for each row execute function public.guard_closed_order_status();

-- 4. Record an unmatched payment (idempotent per order) -------------------------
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

-- 5. Token issuance (server only) ------------------------------------------------
drop function if exists public.issue_settlement_token(uuid, text, numeric, text, text, text);

create or replace function public.issue_settlement_token(
  p_school uuid, p_order text, p_amount numeric, p_currency text,
  p_transid text, p_reference text, p_domain text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_token text;
  v_school uuid; v_amount numeric; v_currency text;
begin
  if p_domain not in ('school_fee', 'platform_subscription') then
    raise exception 'Unknown settlement domain' using errcode = '22023';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Verified amount must be positive' using errcode = '22023';
  end if;
  if p_currency is null or p_currency !~ '^[A-Z]{3}$' then
    raise exception 'Verified currency is required' using errcode = '22023';
  end if;
  if nullif(btrim(coalesce(p_transid, '')), '') is null and nullif(btrim(coalesce(p_reference, '')), '') is null then
    raise exception 'A provider transaction identifier is required' using errcode = '22023';
  end if;

  -- DOMAIN BINDING: the order must exist in the table of the requested domain.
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

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.settlement_verifications
    (token, school_id, order_id, verified_amount, verified_currency,
     verified_transid, verified_reference, domain)
  values (v_token, p_school, p_order, p_amount, p_currency, p_transid, p_reference, p_domain);
  return v_token;
end $$;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text)
  to settlement_service;

-- 6. Shared platform payment application (invoice paid + receipt + renewal) -----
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

  update public.platform_subscription_invoices set status = 'paid', paid_at = now() where id = p_invoice;

  -- Next period starts the day AFTER the paid period ends (000013 also persists the cycle).
  update public.school_subscriptions
     set status = 'active',
         renews_on = v_inv.period_end + 1,
         changed_at = now(), changed_by = p_actor
   where school_id = p_school;
  return v_payment;
end $$;
revoke all on function public._platform_apply_payment(uuid, uuid, text, numeric, text, text, text, uuid, text)
  from public, anon, authenticated;

-- 7. Verified platform settlement (token consumed atomically) ---------------------
-- NOTE: the platform payment kill switch only gates NEW checkouts
-- (create_platform_checkout).  Money that was really charged must never be
-- refused by a later switch change; it is settled or queued for review.
create or replace function public.settle_verified_platform_order(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_tok record;
  v_o public.platform_checkout_orders%rowtype;
  v_payment uuid;
  v_inv_status text;
begin
  update public.settlement_verifications
     set consumed = true, consumed_at = now()
   where token = p_token and domain = 'platform_subscription'
     and consumed = false and expires_at > now()
  returning * into v_tok;
  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('platform:' || v_tok.order_id, 0));
  select * into v_o from public.platform_checkout_orders
    where order_id = v_tok.order_id and school_id = v_tok.school_id for update;
  if not found then
    raise exception 'Order not found for token' using errcode = 'P0002';
  end if;
  if v_o.amount <> v_tok.verified_amount or v_o.currency <> v_tok.verified_currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'already_settled', true);
  end if;

  -- LATE-PAYMENT POLICY: closed order => staff review queue, no settlement.
  if v_o.status in ('cancelled', 'expired', 'failed') then
    perform public.record_unmatched_payment('platform_subscription', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'late_after_closure', v_o.status);
    insert into public.platform_checkout_events (order_id, kind, payload, result)
    values (v_o.order_id, 'sync', jsonb_build_object('order_status', v_o.status), 'unmatched-late-payment');
    return jsonb_build_object('status', 'unmatched', 'order_status', v_o.status, 'policy', 'late_payment_review');
  end if;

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

  v_payment := public._platform_apply_payment(
    v_o.school_id, v_o.invoice_id, v_o.order_id, v_tok.verified_amount, v_tok.verified_currency,
    v_tok.verified_reference, v_tok.verified_transid, v_o.initiated_by, 'gwo:' || v_o.order_id);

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

-- 8. Verified school-fee settlement ---------------------------------------------
create or replace function public.settle_verified_gateway_order(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_tok record;
  v_o public.gateway_orders%rowtype;
begin
  update public.settlement_verifications
     set consumed = true, consumed_at = now()
   where token = p_token and domain = 'school_fee'
     and consumed = false and expires_at > now()
  returning * into v_tok;
  if not found then
    raise exception 'Invalid or expired settlement token' using errcode = '28000';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_tok.school_id::text || ':' || v_tok.order_id, 0));
  select * into v_o from public.gateway_orders
    where school_id = v_tok.school_id and order_id = v_tok.order_id for update;
  if not found then
    raise exception 'Gateway order not found for token' using errcode = 'P0002';
  end if;
  if v_o.amount <> v_tok.verified_amount or v_o.currency <> v_tok.verified_currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'payment_id', v_o.payment_id);
  end if;

  -- LATE-PAYMENT POLICY: closed order => staff review queue, no settlement.
  if v_o.status in ('cancelled', 'expired', 'failed') then
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'late_after_closure', v_o.status);
    return jsonb_build_object('status', 'unmatched', 'order_status', v_o.status, 'policy', 'late_payment_review');
  end if;

  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null);
end $$;
revoke all on function public.settle_verified_gateway_order(text) from public, anon;
grant execute on function public.settle_verified_gateway_order(text) to authenticated;

-- 9. Staff resolution of the review queue ----------------------------------------
create or replace function public.resolve_unmatched_payment(
  p_id uuid, p_resolution text, p_note text, p_payment_id uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_u public.unmatched_payments%rowtype;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_resolution not in ('applied', 'refund_required', 'dismissed') then
    raise exception 'Invalid resolution' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_note, ''))) < 5 then
    raise exception 'A note of at least 5 characters is required' using errcode = '22023';
  end if;
  select * into v_u from public.unmatched_payments where id = p_id for update;
  if not found then raise exception 'Unmatched payment not found' using errcode = 'P0002'; end if;
  if v_u.status <> 'pending_review' then
    raise exception 'Already resolved' using errcode = '55000';
  end if;
  if v_u.domain = 'school_fee' then
    if not public.is_platform_admin() and not public.has_permission(v_u.school_id, 'finance.record_payment') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
    if p_resolution = 'applied' and not exists (
      select 1 from public.payments where school_id = v_u.school_id and id = p_payment_id and status = 'confirmed') then
      raise exception 'Provide the confirmed payment recorded for this charge' using errcode = '22023';
    end if;
  else
    if not public.is_platform_admin() then
      raise exception 'Platform administrator access required' using errcode = '42501';
    end if;
    if p_resolution = 'applied' then
      raise exception 'Use apply_unmatched_platform_payment for platform payments' using errcode = '22023';
    end if;
  end if;
  update public.unmatched_payments
     set status = p_resolution, resolved_by = auth.uid(), resolved_at = now(),
         resolution_note = btrim(p_note), resolved_payment_id = case when p_resolution = 'applied' then p_payment_id end
   where id = p_id;
  perform public.write_audit(v_u.school_id, 'payments.unmatched_resolved', 'unmatched_payments', p_id::text,
    jsonb_build_object('resolution', p_resolution, 'domain', v_u.domain, 'order', v_u.order_id));
  return jsonb_build_object('status', p_resolution);
end $$;
revoke all on function public.resolve_unmatched_payment(uuid, text, text, uuid) from public, anon;
grant execute on function public.resolve_unmatched_payment(uuid, text, text, uuid) to authenticated;

create or replace function public.apply_unmatched_platform_payment(p_id uuid, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_u public.unmatched_payments%rowtype; v_payment uuid;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  if char_length(btrim(coalesce(p_note, ''))) < 5 then
    raise exception 'A note of at least 5 characters is required' using errcode = '22023';
  end if;
  select * into v_u from public.unmatched_payments
    where id = p_id and domain = 'platform_subscription' for update;
  if not found then raise exception 'Unmatched platform payment not found' using errcode = 'P0002'; end if;
  if v_u.status <> 'pending_review' then raise exception 'Already resolved' using errcode = '55000'; end if;
  if v_u.invoice_id is null then raise exception 'No invoice to apply to' using errcode = '22023'; end if;
  -- raises P0001 when the invoice is no longer open: resolve as refund_required instead.
  v_payment := public._platform_apply_payment(
    v_u.school_id, v_u.invoice_id, null, v_u.amount, v_u.currency,
    v_u.gateway_reference, v_u.gateway_transid, auth.uid(), 'late:' || v_u.order_id);
  update public.unmatched_payments
     set status = 'applied', resolved_by = auth.uid(), resolved_at = now(),
         resolution_note = btrim(p_note), resolved_payment_id = v_payment
   where id = p_id;
  perform public.write_audit(v_u.school_id, 'payments.unmatched_applied', 'unmatched_payments', p_id::text,
    jsonb_build_object('order', v_u.order_id));
  return jsonb_build_object('status', 'applied', 'payment_id', v_payment);
end $$;
revoke all on function public.apply_unmatched_platform_payment(uuid, text) from public, anon;
grant execute on function public.apply_unmatched_platform_payment(uuid, text) to authenticated;

-- 10. Close the direct write path to platform order / payment tables ---------------
drop policy if exists pco_write on public.platform_checkout_orders;
revoke insert, update, delete on public.platform_checkout_orders from authenticated;
revoke insert, update, delete on public.platform_subscription_payments from authenticated;
revoke insert, update, delete on public.platform_receipts from authenticated;
revoke insert, update, delete on public.platform_checkout_events from authenticated;

-- 11. Staff cancellation of a school-fee order (the app role has no UPDATE on gateway_orders).
--     Local cancellation only: the provider has no cancel API.  A later successful
--     charge follows the LATE-PAYMENT POLICY above (unmatched_payments review).
create or replace function public.cancel_gateway_order(p_school uuid, p_order text, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if not public.is_platform_admin() and not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.gateway_orders
     set status = 'cancelled', closed_at = now(),
         close_reason = left(coalesce(nullif(btrim(p_reason), ''), 'staff-cancelled'), 300)
   where school_id = p_school and order_id = p_order and status in ('pending', 'processing')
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
