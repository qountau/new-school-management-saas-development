-- ============================================================================
-- S2-015 (High): a gateway charge that only PARTLY fits an invoice left no trace.
--
-- settle_verified_gateway_order() handled "charge larger than the remaining
-- balance" in three branches. The middle one recorded the excess for review and
-- then delegated the FULL amount:
--
--     if v_remaining < v_tok.verified_amount then
--       perform public.record_unmatched_payment(... verified_amount - v_remaining ...);
--     end if;
--     return public.sync_gateway_order(..., v_tok.verified_amount, ...);
--
-- sync_gateway_order -> record_payment refuses with
-- 'Payment exceeds the outstanding balance by %' (22023). That raise rolls back the
-- whole transaction, INCLUDING the unmatched_payments row written moments earlier.
--
-- Measured (invoice 100000; 60000 already paid in cash at the office, balance
-- 40000; parent then pays 100000 via AzamPay):
--     settle RAISED: Payment exceeds the outstanding balance by 60000.00
--     cash=60000.00  review=0  accounted=60000  order=pending
-- No payment, no allocation, no review row; the order stayed 'pending' and its
-- one-time settlement token was already consumed, so a retry could not settle it
-- either. From the system's point of view the parent's money was unrecoverable.
--
-- Fix, two parts in this one migration:
--   1. sync_gateway_order gains p_allocate_cap (default null = previous behaviour).
--      It still verifies p_amount against the ORDER amount, but allocates only what
--      the invoice can absorb; the audit event records both figures.
--   2. settle_verified_gateway_order passes the absorbable amount as the cap and
--      records the remainder in unmatched_payments for staff review. It also locks
--      the invoice rows so a concurrent settlement cannot read the same balance.
--
-- S2-001 stays intact (a genuine charge is never destroyed) and record_payment's
-- over-allocation guard is untouched, so every other caller keeps strict behaviour.
--
-- Rollback/recovery: re-create the previous bodies. No data is rewritten.
-- Forward-only in practice.
-- ============================================================================

begin;

-- ---------- part 1: record_payment can credit less than it received ----------
CREATE OR REPLACE FUNCTION public.record_payment(p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text, p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid DEFAULT NULL::uuid,
  p_allocate_cap numeric DEFAULT NULL)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_existing record; v_currency text; v_remaining numeric(14, 2); v_allocs jsonb := '[]'::jsonb;
  v_inv record; v_take numeric(14, 2); v_payment uuid; v_seq bigint; v_item jsonb; v_ref text;
begin
  if not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Amount must be positive with at most 2 decimals' using errcode = '22023';
  end if;
  if p_method not in ('cash', 'bank_transfer', 'mobile_money', 'cheque') then
    raise exception 'Invalid payment method' using errcode = '22023';
  end if;
  v_ref := public.normalize_payment_reference(p_method, p_reference);
  if char_length(coalesce(p_idempotency_key, '')) < 8 then
    raise exception 'Idempotency key is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_school::text || ':' || p_idempotency_key, 0));
  select id, student_id, amount into v_existing
    from public.payments
   where school_id = p_school and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.student_id <> p_student or v_existing.amount <> p_amount then
      raise exception 'Idempotency key was already used for a different payment' using errcode = '22023';
    end if;
    -- S2-002: replaying a key must describe the SAME allocation target. Returning the
    -- old payment for a different invoice reports success for money that was never
    -- applied, so the mismatch is rejected instead.
    if p_invoice is not null
       and not exists (
         select 1 from public.payment_allocations a
          where a.school_id = p_school and a.payment_id = v_existing.id and a.invoice_id = p_invoice) then
      raise exception 'Idempotency key was already used for a payment against a different invoice'
        using errcode = '22023';
    end if;
    return v_existing.id;
  end if;

  if not exists (select 1 from public.students where school_id = p_school and id = p_student) then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;
  if v_ref is not null and exists (
       select 1 from public.payments
        where school_id = p_school and method = p_method and lower(reference) = lower(v_ref)) then
    raise exception 'That % reference has already been used for another payment',
      replace(p_method, '_', ' ') using errcode = '22023';
  end if;
  select currency into v_currency from public.school_settings where school_id = p_school;

  perform 1 from public.invoices i
    where i.school_id = p_school and i.student_id = p_student and i.status = 'issued'
      and (p_invoice is null or i.id = p_invoice)
    order by i.id for update;

  -- S2-015: p_allocate_cap lets a caller credit LESS than the amount received while
  -- the payment row still records the full amount. Used by verified gateway
  -- settlement when the invoice can absorb only part of a confirmed charge; the
  -- caller records the surplus in unmatched_payments. Without a cap the whole
  -- amount must be allocatable, so the 22023 guard below is unchanged for every
  -- other caller.
  v_remaining := least(p_amount, coalesce(p_allocate_cap, p_amount));
  for v_inv in
    select b.invoice_id, b.balance from public.invoice_balances b
     where b.school_id = p_school and b.student_id = p_student and b.status = 'issued' and b.balance > 0
       and b.currency = v_currency and (p_invoice is null or b.invoice_id = p_invoice)
     order by b.due_on nulls last, b.issued_on, b.invoice_number
  loop
    exit when v_remaining <= 0;
    v_take := least(v_inv.balance, v_remaining);
    v_allocs := v_allocs || jsonb_build_object('invoice_id', v_inv.invoice_id, 'amount', v_take);
    v_remaining := v_remaining - v_take;
  end loop;
  if v_remaining > 0 then
    raise exception 'Payment exceeds the outstanding balance by %', v_remaining using errcode = '22023';
  end if;

  insert into public.payments (school_id, student_id, payer_name, amount, currency, method, reference, received_on, idempotency_key, recorded_by)
  values (p_school, p_student, nullif(btrim(p_payer_name), ''), p_amount, v_currency, p_method, v_ref,
          coalesce(p_received_on, current_date), p_idempotency_key, auth.uid())
  returning id into v_payment;

  for v_item in select * from jsonb_array_elements(v_allocs) loop
    insert into public.payment_allocations (school_id, payment_id, invoice_id, amount)
    values (p_school, v_payment, (v_item ->> 'invoice_id')::uuid, (v_item ->> 'amount')::numeric);
  end loop;

  update public.school_settings set next_receipt_seq = next_receipt_seq + 1
    where school_id = p_school returning next_receipt_seq - 1 into v_seq;
  insert into public.receipts (school_id, payment_id, receipt_number, issued_by)
  values (p_school, v_payment, 'RCT-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'), auth.uid());

  return v_payment;
end $function$;

-- ---------- part 2: sync_gateway_order forwards the cap ----------
CREATE OR REPLACE FUNCTION public.sync_gateway_order(p_school uuid, p_order text, p_status text, p_reference text, p_transid text, p_amount numeric, p_payer text, p_reason text DEFAULT NULL::text,
  p_allocate_cap numeric DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_o public.gateway_orders%rowtype;
  v_payment uuid;
  v_ref text;
  v_actor uuid;
  v_caller uuid;
begin
  -- -----------------------------------------------------------------------
  -- CALLER PERMISSION CHECK
  -- -----------------------------------------------------------------------
  v_caller := auth.uid();
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if not public.is_platform_admin() and not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied: finance.record_payment required' using errcode = '42501';
  end if;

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

  -- S2-010: the money for this order was already returned to the payer. This is
  -- TERMINAL — not a replay. Reporting 'paid' would tell finance the invoice was
  -- credited when nothing was. Refuse explicitly and keep the evidence, so the
  -- refusal survives (a raised exception would roll its own event row back).
  if v_o.status = 'refunded' then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (p_school, p_order, 'error',
            jsonb_build_object('reason', 'settlement_after_refund',
                               'current_status', v_o.status,
                               'requested_status', p_status,
                               'transid', left(coalesce(p_transid, ''), 64),
                               'called_by', v_caller::text),
            'rejected_after_refund');
    return jsonb_build_object('status', 'rejected', 'reason', 'payment_refunded',
                              'terminal', true);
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
    -- S2-015: the payment records the FULL provider-confirmed amount; the cap only
    -- limits how much is credited to the invoice. The caller puts the remainder in
    -- unmatched_payments, so no money is created or lost.
    v_payment := public.record_payment(p_school, v_o.student_id, p_amount, 'mobile_money', v_ref,
                                       current_date, p_payer, 'gwo:' || v_o.order_id, v_o.invoice_id,
                                       p_allocate_cap);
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
end $function$;

-- ---------- part 2: the caller supplies the allocation cap ----------
create or replace function public.settle_verified_gateway_order(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_tok record;
  v_o public.gateway_orders%rowtype;
  v_remaining numeric(14, 2);
  v_payment uuid;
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

  -- S2-007: the money for this order was already returned to the payer.
  if v_o.status = 'refunded' then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (v_o.school_id, v_o.order_id, 'error',
            jsonb_build_object('reason', 'settlement_after_refund',
                               'current_status', 'refunded',
                               'transid', left(coalesce(v_tok.verified_transid, ''), 64)),
            'rejected_after_refund');
    return jsonb_build_object('status', 'rejected', 'reason', 'payment_refunded',
                              'terminal', true);
  end if;

  -- Closed order => the documented late-payment review path (unchanged).
  if v_o.status in ('cancelled', 'expired', 'failed') then
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'late_after_closure', v_o.status);
    return jsonb_build_object('status', 'unmatched', 'order_status', v_o.status, 'policy', 'late_payment_review');
  end if;

  -- S2-001/S2-015: settle what the invoice can still absorb; preserve the rest.
  -- Lock the invoice rows so a concurrent settlement cannot read the same balance.
  perform 1
     from public.invoices i
    where i.school_id = v_o.school_id
      and i.student_id = v_o.student_id
      and i.status = 'issued'
      and (v_o.invoice_id is null or i.id = v_o.invoice_id)
    order by i.id
      for update;

  select coalesce(sum(b.balance), 0) into v_remaining
    from public.invoice_balances b
   where b.school_id = v_o.school_id
     and b.student_id = v_o.student_id
     and b.status = 'issued'
     and b.balance > 0
     and (v_o.invoice_id is null or b.invoice_id = v_o.invoice_id);

  if v_remaining is null or v_remaining <= 0 then
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'over_payment', v_o.status);
    update public.gateway_orders
       set status = 'paid', settled_at = now(), last_checked_at = now(),
           gateway_reference = coalesce(nullif(btrim(coalesce(v_tok.verified_reference, '')), ''), gateway_reference),
           gateway_transid = coalesce(nullif(btrim(coalesce(v_tok.verified_transid, '')), ''), gateway_transid),
           close_reason = 'over_payment_held_for_review'
     where id = v_o.id;
    return jsonb_build_object('status', 'unmatched', 'reason', 'over_payment', 'policy', 'duplicate_or_over_payment');
  end if;

  if v_remaining < v_tok.verified_amount then
    -- Record ONLY the unallocatable remainder, then let the allocatable part settle.
    -- Passing the full amount made record_payment raise, which rolled this row back.
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount - v_remaining, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'over_payment', v_o.status);
  end if;

  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null, v_remaining);
end $function$;

comment on function public.settle_verified_gateway_order(text) is
  'S2-007/S2-015: verified settlement. Refuses refunded orders; allocates only what the invoice can absorb and holds the remainder in unmatched_payments.';

comment on function public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text, numeric) is
  'S2-010/S2-015: refunded is terminal; p_allocate_cap limits the amount credited to the invoice while the caller holds the remainder for review.';


-- ---------- part 4: retire the old arities ----------
-- Adding a DEFAULTed parameter creates a NEW function instead of replacing the old
-- one, so the previous signatures must be dropped explicitly or every call becomes
-- ambiguous ('function ... is not unique'). Done here, at the end, so all new
-- definitions and the caller above bind to the new arity first.
-- settle_verified_gateway_order is NOT dropped: it keeps its exact signature
-- (text -> jsonb) and is re-created above by create-or-replace.
drop function if exists public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text);
drop function if exists public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid);


-- ---------- part 5: restore the privileges the drops removed ----------
-- DROP + CREATE resets a function's ACL to PostgreSQL's built-in default, which
-- grants EXECUTE to PUBLIC. That silently re-exposed BOTH money functions to anon
-- (caught by the Section-1 R10-01 structural test: 'no SECURITY DEFINER is
-- executable by anon'). Re-apply the exact pre-existing grants:
--   record_payment      -> authenticated (+ owner); it has its own permission check
--   sync_gateway_order  -> owner only; reached through settle_verified_gateway_order
revoke all on function public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid, numeric) from public, anon;
revoke all on function public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text, numeric) from public, anon, authenticated;
grant execute on function public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid, numeric) to authenticated;

commit;
