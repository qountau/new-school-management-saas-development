-- ============================================================================
-- S2-010 (Medium): a refunded online order must never be resurrected.
--
-- S2-007 introduced the terminal `refunded` state on gateway_orders and taught
-- settle_verified_gateway_order() to refuse it. sync_gateway_order() — the
-- allocation core that settle_verified_gateway_order() delegates to — was not
-- covered. It only short-circuits on `paid`:
--
--     if v_o.status = 'paid' then return {status:'paid', ...}; end if;
--
-- so calling it with 'paid' against a REFUNDED order flipped the order back to
-- 'paid'. Measured before this migration (owner/settlement authority):
--     after refund : {status:'refunded', close_reason:'refunded: AZRF-77 — ...'}
--     sync_gateway_order(...'paid'...) -> {status:'paid', payment_id:...}
--     order now    : {status:'paid'}   payment: reversed
--     public page  : "paid"
-- i.e. the parent was told the invoice was paid for money that had been returned.
--
-- Today the function is not executable by application roles, so this is a latent
-- hole rather than a live exploit — but it sits directly under the verified
-- settlement path and would become live the moment that grant is restored.
--
-- Fix: treat 'refunded' like 'paid' in the replay branch. Replaying a settlement
-- for an order whose money was returned is NOT success; it returns an explicit
-- refusal and records the anomaly, so finance sees it instead of a silent re-pay.
--
-- Rollback/recovery: this migration only replaces one function definition with a
-- strictly more restrictive one. Reverting it re-creates the S2-010 behaviour; no
-- data is rewritten and no financial row is modified, so reverting is safe but
-- re-opens the defect. Forward-only in practice.
-- ============================================================================

begin;

create or replace function public.sync_gateway_order(
  p_school uuid, p_order text, p_status text, p_reference text,
  p_transid text, p_amount numeric, p_payer text, p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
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
    v_payment := public.record_payment(p_school, v_o.student_id, p_amount, 'mobile_money', v_ref,
                                       current_date, p_payer, 'gwo:' || v_o.order_id, v_o.invoice_id);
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

comment on function public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text) is
  'S2-010: a refunded order is terminal — settlement replays return {status:rejected,reason:payment_refunded} and record a rejected_after_refund event instead of restoring paid.';

commit;
