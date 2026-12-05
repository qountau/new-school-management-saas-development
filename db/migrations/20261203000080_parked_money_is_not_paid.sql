-- S2-062: the gateway order state machine lied about parked money.
--
-- A charge parked by S2-060 (closed month) is marked `paid` with `payment_id = null` and
-- `close_reason = 'closed_period_held_for_review'`. Both idempotent replay guards then answered
-- from the status alone:
--
--   settle_verified_gateway_order:  if v_o.status = 'paid' then return {status:'paid', payment_id: v_o.payment_id}
--   sync_gateway_order:             if v_o.status = 'paid' then return {status:'paid', payment_id: v_o.payment_id}
--
-- Measured on a parked order:
--
--   replay settle -> {status:'paid', payment_id:null}      (ACCEPTED)
--   webhook.ts    -> r.status === 'paid' -> "Settled"
--
-- so the school was told the invoice was credited while nothing had been credited and the
-- charge was still sitting in the review queue. This is the same class of lie S2-007 fixed for
-- refunded orders, and it arrived with the park added in S2-060.
--
-- There is a second hole behind it: refunded money was only protected while the order still
-- said `refunded`. A refund closes the order with `where payment_id = p_payment and status =
-- 'paid'`, but a parked order is refunded through `resolve_unmatched_payment`, which leaves the
-- order untouched -- and the over-payment path even sets `paid` explicitly. A replay after a
-- refund would therefore claim `paid` again.
--
-- Fix: the queue is authoritative. If a charge for this order is still undecided, or was
-- decided as a refund, the answer is never "paid".

-- 1. the one predicate both guards use
--
-- "Undecided" has to name the exact state that lies: an order the school has already marked
-- PAID, with no payment attached, while its charge is still in the review queue. That is the
-- parked shape. Two blunter predicates were measured and both were wrong:
--
--   * "any pending queue row"        -> fired on the partial-capacity branch (S2-015), which
--                                       legitimately settles what an invoice absorbs and parks
--                                       the remainder on the same order, and which also calls
--                                       sync_gateway_order internally AFTER recording the
--                                       queue row. Answering awaiting_review there denied a
--                                       settlement that had already happened.
--   * "any pending row and no payment" -> still fired on that internal call, because the
--                                       payment is created after the queue row.
--
-- Naming the parked shape makes an internal follow-up (order still pending) invisible, while a
-- replay of a parked order (order paid, payment null, queue pending) is caught.
create or replace function public.gateway_order_charge_undecided(p_school uuid, p_order text)
returns boolean
language sql
stable
security invoker
set search_path to ''
as $function$
  select exists (
    select 1
      from public.gateway_orders g
      join public.unmatched_payments u
        on u.school_id = g.school_id and u.order_id = g.order_id
     where g.school_id = p_school
       and g.order_id = p_order
       and g.status = 'paid'
       and g.payment_id is null
       and u.status = 'pending_review'
  )
$function$;

create or replace function public.gateway_order_charge_refunded(p_school uuid, p_order text)
returns boolean
language sql
stable
security invoker
set search_path to ''
as $function$
  select exists (
    select 1 from public.unmatched_payments u
     where u.school_id = p_school
       and u.order_id = p_order
       and u.status = 'refund_required'
  )
$function$;

revoke all on function public.gateway_order_charge_refunded(uuid, text) from public, anon;
grant execute on function public.gateway_order_charge_refunded(uuid, text) to authenticated;

-- 2. settle_verified_gateway_order: answer honestly before the refund/paid branches
create or replace function public.settle_verified_gateway_order(p_token text)
returns jsonb
language plpgsql
security definer
set search_path to ''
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
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount - v_remaining, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'over_payment', v_o.status);
  end if;

  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null, v_remaining);
end $function$;

-- 3. sync_gateway_order: same guard on the other replay path. Its body is otherwise unchanged,
--    so this replaces only the two branches that answered from `status` alone.
create or replace function public.sync_gateway_order(
  p_school uuid, p_order text, p_status text, p_reference text, p_transid text,
  p_amount numeric, p_payer text, p_reason text default null, p_allocate_cap numeric default null
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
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

  update public.gateway_orders set last_checked_at = now(),
    gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
    gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid)
  where id = v_o.id;
  return jsonb_build_object('status', p_status);
end $function$;

revoke all on function public.settle_verified_gateway_order(text) from public, anon;
grant execute on function public.settle_verified_gateway_order(text) to authenticated;
-- S2-050: the allocation core is deliberately NOT reachable by an application role -- it is
-- called from inside settle_verified_gateway_order, which is SECURITY DEFINER. Granting it to
-- `authenticated` here (as an earlier draft of this migration did) broke that contract and was
-- caught by the S2-050 test. Only the two service roles that already held it keep it.
revoke all on function public.sync_gateway_order(uuid,text,text,text,text,numeric,text,text,numeric) from public, anon, authenticated;
-- (no grant: the allocation core is owner-only, reached solely through the SECURITY DEFINER
--  settle_verified_gateway_order -- the same shape migration …000052 restored)
