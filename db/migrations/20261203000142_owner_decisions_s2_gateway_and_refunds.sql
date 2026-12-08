-- ===========================================================================
-- The owner's two decisions on the Section 2 deep audit's open items.
--
-- 1. S2-C2-01: one live online checkout per invoice.
--    Before: a second call with a different amount expired the first order and
--    minted another, so several payment links could exist for one debt (measured:
--    three live checkouts totalling 100,000 against 50,000 owed). Now an existing
--    pending/processing order is returned whatever the amount, and nothing is
--    expired by this function. A whole-pupil checkout obeys the same rule against
--    the pupil's live orders, because it covers the same money.
--
-- 2. S2-C1-02: separation of duties on refunds.
--    Before: a user holding finance.record_payment and finance.approve_refund
--    could refund a payment they had recorded themselves. Now 'refund' refuses
--    when the caller is the recorded_by, unless they hold school_owner. 'reversal'
--    (an entry made in error, no money moved) stays available to the recorder.
--
-- Bodies below are the LIVE definitions with the changed block replaced; nothing
-- else is retyped.
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.create_gateway_order(p_school uuid, p_student uuid, p_invoice uuid, p_amount numeric, p_buyer_name text, p_buyer_phone text, p_buyer_email text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_order text;
  v_token text;
  v_currency text;
  v_outstanding numeric(14, 2);
  v_existing text;
  v_existing_amount numeric(14, 2);
  v_scope_invoice boolean := false;
begin
  if not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  if coalesce((select value from public.system_settings where key = 'online_payments_enabled'), 'off') <> 'on' then
    raise exception 'Online payments are switched off for this platform' using errcode = '55000';
  end if;

  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Amount must be positive with at most 2 decimals' using errcode = '22023';
  end if;
  -- S2-006: AzamPay MNO checkout only accepts whole currency units
  -- (toSafeWholeAmount() throws otherwise). Refuse here, where the caller gets a
  -- clear 22023, instead of creating an order that must fail at checkout.
  if p_amount <> trunc(p_amount) then
    raise exception 'Online payment amounts must be a whole number of currency units (%). Instead ask for % or %',
      p_amount, trunc(p_amount), trunc(p_amount) + 1 using errcode = '22023';
  end if;

  if not exists (select 1 from public.students where school_id = p_school and id = p_student and status = 'active') then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;

  if p_invoice is not null
     and not exists (
       select 1 from public.invoices
        where school_id = p_school and id = p_invoice and student_id = p_student and status = 'issued') then
    raise exception 'Invoice not found for this student' using errcode = 'P0002';
  end if;

  select currency into v_currency from public.school_settings where school_id = p_school;
  if v_currency is null then
    raise exception 'School settings missing' using errcode = 'P0002';
  end if;

  -- S2-C2-01 (owner decision): ONE live checkout per debt, whatever the amount.
  --
  -- The debt is the invoice when a per-invoice link was asked for, and the pupil's
  -- whole balance when it was not. An invoice checkout already open for this pupil is
  -- just as good a link for part of that money, so it is returned too: before this, a
  -- parent could hold an invoice link for 30,000 AND a whole-pupil link for 50,000
  -- against 50,000 of debt (measured).
  --
  -- Any live checkout for the pupil is a link for some of this debt, so it is returned
  -- rather than minting a second one. The order matters:
  --   1. the lock, so two concurrent requests cannot both pass the check (S2-001);
  --   2. the pupil's live orders -- for a whole-pupil request this is the whole test,
  --      for a per-invoice request it is the fallback;
  --   3. the invoice's own live order, preferring one that matches exactly.
  -- Never expiring anything here is the point: a stale link that still works is a
  -- feature, and a charge against it is preserved by settle_verified_gateway_order.
  perform pg_advisory_xact_lock(hashtextextended('gateway-order:' || p_student::text, 0));
  if p_invoice is not null then
    perform pg_advisory_xact_lock(hashtextextended('gateway-order:' || p_invoice::text, 0));
  end if;

  select o.order_id, o.amount, (o.invoice_id = p_invoice)
    into v_existing, v_existing_amount, v_scope_invoice
    from public.gateway_orders o
   where o.school_id = p_school
     and o.student_id = p_student
     and o.status in ('pending', 'processing')
     and (p_invoice is null or o.invoice_id = p_invoice or o.invoice_id is null)
   order by (p_invoice is not null and o.invoice_id = p_invoice) desc,
            (o.amount = p_amount) desc,
            o.initiated_at desc,
            o.order_id desc
   limit 1;

  if v_existing is not null then
    -- Deliberate behaviour change: the caller does not get a checkout for the amount
    -- it asked for when one is already open. The response says so -- reused = true,
    -- amount = the order actually returned, requested_amount = what was asked for,
    -- different_amount = whether they disagree, scope = what that order covers.
    return jsonb_build_object(
      'order_id', v_existing,
      'reused', true,
      'amount', v_existing_amount::text,
      'requested_amount', p_amount::text,
      'different_amount', v_existing_amount <> p_amount,
      'scope', case when v_scope_invoice then 'invoice' else 'pupil' end,
      'public_token', (select public_token from public.gateway_orders
                        where school_id = p_school and order_id = v_existing));
  end if;

  -- The cap: an order may never exceed what is actually owed on the debt it covers.
  -- This select was dropped when the reuse block above was rewritten; the guard below
  -- was then reading an uninitialised variable, so any amount was accepted.
  select coalesce(sum(b.balance) filter (
           where b.status = 'issued' and b.balance > 0 and b.currency = v_currency), 0)
    into v_outstanding
    from public.invoice_balances b
   where b.school_id = p_school
     and b.student_id = p_student
     and (p_invoice is null or b.invoice_id = p_invoice);

  if v_outstanding < p_amount then
    raise exception 'Online order exceeds the outstanding balance (%)', v_outstanding using errcode = '22023';
  end if;

  v_order := 'pay' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.gateway_orders (
    school_id, student_id, invoice_id, order_id, public_token, provider,
    amount, currency, buyer_name, buyer_phone, buyer_email, initiated_by
  ) values (
    p_school, p_student, p_invoice, v_order, v_token, 'azampay',
    p_amount, v_currency,
    nullif(btrim(coalesce(p_buyer_name, '')), ''),
    p_buyer_phone,
    nullif(btrim(coalesce(p_buyer_email, '')), ''),
    auth.uid()
  );

  insert into public.gateway_events (school_id, order_id, kind, payload, result)
  values (p_school, v_order, 'create',
          jsonb_build_object('amount', p_amount::text, 'currency', v_currency, 'invoice', p_invoice),
          'created');

  return jsonb_build_object('order_id', v_order, 'public_token', v_token, 'reused', false);
end $function$;

CREATE OR REPLACE FUNCTION public.reverse_payment(p_school uuid, p_payment uuid, p_kind text, p_reason text, p_provider_reference text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status text;
  v_ref text;
  v_orders integer := 0;
begin
  if not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind not in ('reversal', 'refund') then raise exception 'Invalid kind' using errcode = '22023'; end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;

  -- S2-053: money leaving the school must be traceable to the provider transaction
  -- that returned it. A reversal (entered in error) moves no money and needs none.
  v_ref := nullif(btrim(coalesce(p_provider_reference, '')), '');
  if p_kind = 'refund' then
    if v_ref is null or char_length(v_ref) < 4 then
      raise exception 'A refund requires the provider refund reference (at least 4 characters)'
        using errcode = '22023',
              hint = 'Choosing "Refund to payer" means money was returned; record the M-Pesa/bank reference. Use "Reversal" for an entry made in error.';
    end if;
  end if;

  select status into v_status from public.payments where school_id = p_school and id = p_payment for update;
  if v_status is null then raise exception 'Payment not found' using errcode = 'P0002'; end if;
  if v_status = 'reversed' then raise exception 'Payment is already reversed' using errcode = '22023'; end if;
  -- S2-C1-02 (owner decision): the same separation of duties expenses already have.
  -- The person who recorded a payment cannot refund it themselves -- returning money
  -- is the second signature, not part of taking it. A refund moves cash out; a
  -- reversal corrects an entry that never happened and is allowed to the recorder,
  -- because nothing leaves the school.
  --
  -- The school OWNER is exempt: they are the sole authority in a small school, and
  -- the permission they would need to ask for is one they already hold.
  if p_kind = 'refund'
     and exists (select 1 from public.payments where school_id = p_school and id = p_payment
                  and recorded_by is not null and recorded_by = auth.uid())
     and not ('school_owner' = any (public.my_role_keys(p_school))) then
    raise exception 'You cannot refund a payment you recorded yourself'
      using errcode = '42501',
      hint = 'Ask a head teacher or the school owner to approve the refund. Use "Reversal" for an entry entered by mistake.';
  end if;

  update public.payments set status = 'reversed' where school_id = p_school and id = p_payment;
  insert into public.payment_reversals (school_id, payment_id, kind, reason, reversed_by)
  values (p_school, p_payment, p_kind,
          left(case when v_ref is null then btrim(p_reason)
                    else btrim(p_reason) || ' [provider refund: ' || v_ref || ']' end, 300),
          auth.uid());

  -- S2-053: a refund closes the gateway orders this payment settled, exactly as
  -- refund_payment does. Leaving them 'paid' both hides the refund from the provider
  -- statement and disables the S2-007 revival guard, which keys off 'refunded'.
  if p_kind = 'refund' then
    update public.gateway_orders
       set status = 'refunded',
           last_checked_at = now(),
           close_reason = left('refunded: ' || coalesce(v_ref, '') || ' — ' || btrim(p_reason), 300)
     where school_id = p_school and payment_id = p_payment and status = 'paid';
    get diagnostics v_orders = row_count;

    perform public.write_audit(p_school, 'payments.refunded', 'payments', p_payment::text,
      jsonb_build_object('provider_refund_reference', v_ref, 'orders_moved_to_refunded', v_orders));
  end if;

  return jsonb_build_object('payment_status', 'reversed', 'kind', p_kind,
                            'orders_refunded', v_orders, 'provider_refund_reference', v_ref);
end
$function$;
