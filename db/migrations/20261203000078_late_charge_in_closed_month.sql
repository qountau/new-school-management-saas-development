-- S2-060: a verified gateway charge that arrives while its settlement month is closed must be
-- PARKED, not rejected. See the comment inside the function for the measured defect.
CREATE OR REPLACE FUNCTION public.settle_verified_gateway_order(p_token text)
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
  --
  -- The period gate refuses money dated inside a closed month, and this settlement path dates
  -- the payment with the server's current_date. When that date falls in a closed month the
  -- gate raised 22023 out of here; the caller rolled back and answered "Settlement failed",
  -- leaving gateway_orders pending, no payment row and NOTHING parked. The money existed at
  -- the provider and the school could not see it. Measured on a fresh database with the
  -- month closed:
  --   settle -> 22023 "The period containing 2026-12-05 is closed."
  --   gateway_orders.status = 'pending', payments 0, unmatched_payments 0
  --
  -- A verified charge is parked in the review queue instead. That queue has no business
  -- date: it is a list of things finance must decide about, so it can hold a charge from any
  -- month. The order is stamped paid for the same reason the over-payment path does it — the
  -- charge DID happen at the provider, and leaving it pending invites a second settlement.
  if coalesce(public.money_period_is_closed(v_o.school_id, current_date), 'open') = 'closed' then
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
                               'currency', v_tok.verified_currency, 'settlement_date', current_date::text),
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
    -- Passing the full amount made record_payment raise, which rolled this row back.
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount - v_remaining, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'over_payment', v_o.status);
  end if;

  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null, v_remaining);
end $function$
