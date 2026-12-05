-- S2-064: applying a parked charge left the gateway order pointing at nothing.
--
-- resolve_unmatched_payment(..., 'applied', payment) credited the invoice and closed the queue
-- row, but never wrote the payment onto gateway_orders. The order kept
-- close_reason = 'closed_period_held_for_review' and payment_id = null, so a replay answered
-- {status:'paid', payment_id:null} and the refund path could not find the money.
-- See the comment inside the function for the measurement.
CREATE OR REPLACE FUNCTION public.resolve_unmatched_payment(p_id uuid, p_resolution text, p_note text, p_payment_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_u public.unmatched_payments%rowtype; v_p public.payments%rowtype;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_resolution not in ('applied','refund_required','dismissed') then raise exception 'Invalid resolution' using errcode='22023'; end if;
  if char_length(btrim(coalesce(p_note,'')))<5 then raise exception 'A note of at least 5 characters is required' using errcode='22023'; end if;
  select * into v_u from public.unmatched_payments where id=p_id for update;
  if not found then raise exception 'Unmatched payment not found' using errcode='P0002'; end if;
  if v_u.status<>'pending_review' then raise exception 'Already resolved' using errcode='55000'; end if;
  if v_u.domain<>'school_fee' then raise exception 'Platform administrator workflow required' using errcode='42501'; end if;
  if not public.has_permission(v_u.school_id,'finance.record_payment') then raise exception 'Permission denied' using errcode='42501'; end if;
  if p_resolution='applied' then
    if v_u.evidence_status<>'provider_confirmed' or v_u.provider_amount is null or v_u.provider_currency is null then
      raise exception 'Provider amount and currency are not verified' using errcode='22023';
    end if;
    if p_payment_id is null then raise exception 'Provide the confirmed payment recorded for this charge' using errcode='22023'; end if;
    select * into v_p from public.payments where id=p_payment_id and school_id=v_u.school_id and status='confirmed' for update;
    if not found then raise exception 'Payment not found or not confirmed' using errcode='P0002'; end if;
    if v_p.amount<>v_u.provider_amount or btrim(v_p.currency)<>btrim(v_u.provider_currency) then raise exception 'Payment does not match verified provider evidence' using errcode='22023'; end if;
    if not exists(select 1 from public.payment_allocations a where a.school_id=v_u.school_id and a.payment_id=p_payment_id and a.invoice_id=v_u.invoice_id) then
      raise exception 'Payment does not belong to this invoice' using errcode='22023';
    end if;
    if exists(select 1 from public.unmatched_payments x where x.resolved_payment_id=p_payment_id and x.id<>p_id and x.status='applied') then
      raise exception 'Payment already used for another unmatched transaction' using errcode='22023';
    end if;
  end if;
  -- S2-062: applying a queue item is the moment the money is finally credited, so it is also
  -- the moment the gateway order can honestly say WHICH payment settled it. Before this, the
  -- order kept close_reason = 'closed_period_held_for_review' and payment_id = null forever, so
  -- every later replay of that order answered {status:'paid', payment_id:null} -- the amount
  -- was right and the reference was missing, which is what the refund path needs to reach
  -- real money. Measured: after resolve(...,'applied'), the order still had payment_id null.
  if p_resolution = 'applied' then
    update public.gateway_orders
       set payment_id = p_payment_id,
           close_reason = null,
           last_checked_at = now()
     where school_id = v_u.school_id and order_id = v_u.order_id and payment_id is null;
  end if;

  update public.unmatched_payments set status=p_resolution,resolved_by=auth.uid(),resolved_at=now(),resolution_note=btrim(p_note),
    resolved_payment_id=case when p_resolution='applied' then p_payment_id end where id=p_id;
  insert into public.unmatched_payment_resolutions(unmatched_id,resolution,note,payment_id,actor_id)
  values(p_id,p_resolution,btrim(p_note),case when p_resolution='applied' then p_payment_id end,auth.uid());
  perform public.write_audit(v_u.school_id,'payments.unmatched_resolved','unmatched_payments',p_id::text,
    jsonb_build_object('resolution',p_resolution,'domain',v_u.domain,'order',v_u.order_id,'evidence_status',v_u.evidence_status));
  return jsonb_build_object('status',p_resolution);
end $function$
