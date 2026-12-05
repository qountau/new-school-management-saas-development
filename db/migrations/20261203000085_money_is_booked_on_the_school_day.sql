-- ============================================================================
-- S2-070  MONEY IS BOOKED ON THE SCHOOL'S DAY, NOT THE SERVER'S
--
-- Measured at 21:0x UTC with the school on Africa/Dar_es_Salaam (UTC+3), as the owner:
--   record_payment(..., received_on = null)          -- the ordinary "cash taken today" call
--     -> REFUSED: "A payment dated 2026-12-05 (1 day(s) before today) needs a reason for the
--        late entry."   The school's day was 2026-12-06.
-- Two different notions of "today" live in one function:
--   line "v_on := coalesce(p_received_on, current_date)"   <- server clock
--   line "v_today := (now() at time zone v_tz)::date"      <- school calendar
-- For the three hours a day those disagree, the product books today's money under YESTERDAY
-- and then rejects it for being backdated. A cashier at 00:30 local time cannot take a payment.
--
-- The same server clock decides the gateway path: sync_gateway_order calls
-- _record_payment_capped with current_date, so an online payment taken just after local
-- midnight is filed against the previous day -- and if that previous day falls in a closed
-- month, S2-060 parks a perfectly ordinary payment for review, which is one of the ways
-- "money that is not late" ends up in the headmaster's queue.
--
-- Fix: one expression for "the school's today", used for booking and for the period check.
-- ============================================================================

-- ---------------------------------------------------------------- the RPC -------
-- Only the default-date expression changes. The future-date check, the closed-period gate,
-- the backdate-reason gate, the advisory lock and the idempotency block are untouched.
create or replace function public.school_today(p_school uuid)
returns date language sql stable set search_path = '' as $$
  select (now() at time zone coalesce(
    (select s.timezone from public.school_settings s where s.school_id = p_school),
    'Africa/Dar_es_Salaam'))::date
$$;
revoke all on function public.school_today(uuid) from public, anon;
grant execute on function public.school_today(uuid) to authenticated;

-- ------------------------------------------------------- the RPC itself --------
-- v_on (the booking date, and the date the backdate reason is judged against) now comes from
-- the school's calendar. The ledgers below it receive v_on rather than a second current_date,
-- so the row, the reason and the period decision all agree on one day.
create or replace function public._record_payment_capped(p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text, p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid DEFAULT NULL::uuid, p_allocate_cap numeric DEFAULT NULL::numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_existing record; v_currency text; v_remaining numeric(14, 2); v_allocs jsonb := '[]'::jsonb;
  v_inv record; v_take numeric(14, 2); v_payment uuid; v_seq bigint; v_item jsonb; v_ref text;
  v_open_other int; v_open_same int; v_tz text; v_today date;
  v_on date; v_reason text; v_days int;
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

  -- S2-054: the date the money is booked under is the accounting period.
  select coalesce(s.timezone, 'Africa/Dar_es_Salaam') into v_tz
    from public.school_settings s where s.school_id = p_school;
  v_tz := coalesce(v_tz, 'Africa/Dar_es_Salaam');
  v_today := (now() at time zone v_tz)::date;
  if p_received_on is not null and p_received_on > v_today then
    raise exception
      'A payment cannot be dated in the future (% is after today, % in this school''s timezone).',
      p_received_on, v_today
      using errcode = '22023',
            hint = 'Use the date the money was actually received.';
  end if;

  -- S2-056: a closed month accepts no new money.
  if p_received_on is not null and public.money_period_is_closed(p_school, p_received_on) = 'closed' then
    raise exception
      'The period containing % is closed. Reopen it before recording money in it.', p_received_on
      using errcode = '22023',
            hint = 'A closed month accepts no new payments until the headmaster reopens it.';
  end if;

  -- S2-055: money dated before today is a correction, and must say so.
  v_on := coalesce(p_received_on, public.school_today(p_school));
  v_days := v_today - v_on;
  v_reason := nullif(btrim(coalesce(current_setting('app.money_backdate_reason', true), '')), '');
  if v_days > 0 and v_reason is null then
    raise exception
      'A payment dated % (% day(s) before today) needs a reason for the late entry.',
      v_on, v_days
      using errcode = '22023',
            hint = 'Enter why the money is being recorded late, e.g. "collected at the bank on Saturday".';
  end if;
  if v_reason is not null and v_days <= 0 then
    -- A reason for money entered on its own date would be misleading in the report.
    v_reason := null;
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
  -- S2-044: when NOTHING could be allocated, the cause is often a currency mismatch
  -- rather than an over-payment. Saying "exceeds the outstanding balance" about the full
  -- amount is then false and sends the operator to the wrong place, so name it.
  if v_remaining > 0 then
    select count(*) filter (where b.currency <> v_currency),
           count(*) filter (where b.currency = v_currency)
      into v_open_other, v_open_same
      from public.invoice_balances b
     where b.school_id = p_school and b.student_id = p_student
       and b.status = 'issued' and b.balance > 0
       and (p_invoice is null or b.invoice_id = p_invoice);

    if v_remaining = p_amount and v_open_other > 0 and v_open_same = 0 then
      raise exception
        'This student has % outstanding invoice(s), but none is in the school''s currency '
        '(%). The payment cannot be allocated to a differently denominated invoice.',
        v_open_other, v_currency
        using errcode = '22023',
              hint = 'Check the invoice currency against the school settings: this is a '
                     'currency mismatch, not an over-payment.';
    end if;

    raise exception 'Payment exceeds the outstanding balance by %', v_remaining using errcode = '22023';
  end if;

  insert into public.payments (school_id, student_id, payer_name, amount, currency, method, reference,
                               received_on, idempotency_key, recorded_by, backdate_reason)
  values (p_school, p_student, nullif(btrim(p_payer_name), ''), p_amount, v_currency, p_method, v_ref,
          coalesce(p_received_on, v_on), p_idempotency_key, auth.uid(), v_reason)
  returning id into v_payment;

  for v_item in select * from jsonb_array_elements(v_allocs) loop
    insert into public.payment_allocations (school_id, payment_id, invoice_id, amount)
    values (p_school, v_payment, (v_item ->> 'invoice_id')::uuid, (v_item ->> 'amount')::numeric);
  end loop;

  update public.school_settings set next_receipt_seq = next_receipt_seq + 1
    where school_id = p_school returning next_receipt_seq - 1 into v_seq;
  insert into public.receipts (school_id, payment_id, receipt_number, issued_by)
  values (p_school, v_payment, 'RCT-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'), auth.uid());

  -- S2-055: the audit entry now states the backdating explicitly, so the report can be
  -- explained from the month it changed rather than from the row's created_at.
  if v_days > 0 then
    perform public.write_audit(p_school, 'payments.backdated', 'payments', v_payment::text,
      jsonb_build_object('received_on', v_on, 'entered_on', v_today, 'days_back', v_days,
                         'reason', v_reason));
  end if;

  return v_payment;
end
$function$;

-- ------------------------------------------------------- the gateway path ------
-- The two places the settlement trusted the server clock now ask the school.

create or replace function public.sync_gateway_order(p_school uuid, p_order text, p_status text, p_reference text, p_transid text, p_amount numeric, p_payer text, p_reason text DEFAULT NULL::text, p_allocate_cap numeric DEFAULT NULL::numeric)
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

  perform pg_advisory_xact_lock(hashtextextended(p_school::text || ':' || p_order, 0));
  select * into v_o from public.gateway_orders
    where school_id = p_school and order_id = p_order for update;
  if not found then
    raise exception 'Gateway order not found' using errcode = 'P0002';
  end if;

  -- S2-062: the queue decides, exactly as in settle_verified_gateway_order.
  if public.gateway_order_charge_refunded(p_school, p_order) then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (p_school, p_order, 'error',
            jsonb_build_object('reason', 'settlement_after_queue_refund', 'current_status', v_o.status),
            'rejected_after_refund');
    return jsonb_build_object('status', 'rejected', 'reason', 'payment_refunded', 'terminal', true);
  end if;
  if public.gateway_order_charge_undecided(p_school, p_order) then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (p_school, p_order, 'sync',
            jsonb_build_object('policy', 'awaiting_review', 'current_status', v_o.status),
            'unmatched-awaiting-review');
    return jsonb_build_object('status', 'unmatched', 'reason', 'awaiting_review', 'policy', 'closed_period_review');
  end if;

  if v_o.status = 'refunded' then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (p_school, p_order, 'error',
            jsonb_build_object('reason', 'settlement_after_refund', 'current_status', v_o.status,
                               'requested_status', p_status, 'transid', left(coalesce(p_transid, ''), 64),
                               'called_by', v_caller::text),
            'rejected_after_refund');
    return jsonb_build_object('status', 'rejected', 'reason', 'payment_refunded', 'terminal', true);
  end if;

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
    v_payment := public._record_payment_capped(p_school, v_o.student_id, p_amount, 'mobile_money', v_ref,
                                       (now() at time zone coalesce((select s.timezone from public.school_settings s where s.school_id = p_school), 'Africa/Dar_es_Salaam'))::date, p_payer, 'gwo:' || v_o.order_id, v_o.invoice_id,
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

  update public.gateway_orders set last_checked_at = now(),
    gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
    gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid)
  where id = v_o.id;
  return jsonb_build_object('status', p_status);
end $function$;

create or replace function public.settle_verified_gateway_order(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  -- S2-062: the queue decides. A charge still held for review must never be answered as
  -- paid -- it is not in an invoice, and saying 'paid' makes the caller report "Settled".
  if public.gateway_order_charge_refunded(v_o.school_id, v_o.order_id) then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (v_o.school_id, v_o.order_id, 'error',
            jsonb_build_object('reason', 'settlement_after_queue_refund',
                               'current_status', v_o.status),
            'rejected_after_refund');
    return jsonb_build_object('status', 'rejected', 'reason', 'payment_refunded', 'terminal', true);
  end if;

  if public.gateway_order_charge_undecided(v_o.school_id, v_o.order_id) then
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (v_o.school_id, v_o.order_id, 'sync',
            jsonb_build_object('policy', 'awaiting_review', 'current_status', v_o.status),
            'unmatched-awaiting-review');
    return jsonb_build_object('status', 'unmatched', 'reason', 'awaiting_review',
                              'policy', 'closed_period_review');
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

  -- S2-060: a closed month is not a reason to lose a real charge.
  -- The period gate refuses money dated inside a closed month, and this settlement path dates
  -- the payment with the server's current_date. A verified charge is parked in the review
  -- queue instead; that queue has no business date, so it can hold a charge from any month.
  -- The order is stamped paid because the charge DID happen at the provider.
  if coalesce(public.money_period_is_closed(v_o.school_id, (now() at time zone coalesce((select s.timezone from public.school_settings s where s.school_id = v_o.school_id), 'Africa/Dar_es_Salaam'))::date), 'open') = 'closed' then
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'late_after_closure', v_o.status);
    update public.gateway_orders
       set status = 'paid', settled_at = now(), last_checked_at = now(),
           gateway_reference = coalesce(nullif(btrim(coalesce(v_tok.verified_reference, '')), ''), gateway_reference),
           gateway_transid = coalesce(nullif(btrim(coalesce(v_tok.verified_transid, '')), ''), gateway_transid),
           close_reason = 'closed_period_held_for_review'
     where id = v_o.id;
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (v_o.school_id, v_o.order_id, 'sync',
            jsonb_build_object('policy', 'closed_period_review', 'amount', v_tok.verified_amount::text,
                               'currency', v_tok.verified_currency, 'settlement_date', (now() at time zone coalesce((select s.timezone from public.school_settings s where s.school_id = v_o.school_id), 'Africa/Dar_es_Salaam'))::date::text),
            'unmatched-closed-period');
    return jsonb_build_object('status', 'unmatched', 'reason', 'closed_period',
                              'policy', 'closed_period_review');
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
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount - v_remaining, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'over_payment', v_o.status);
  end if;

  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null, v_remaining);
end $function$;