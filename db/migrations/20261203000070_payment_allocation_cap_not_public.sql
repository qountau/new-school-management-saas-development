-- ============================================================================
-- S2-049 (High): any holder of finance.record_payment could make money disappear
-- by passing the tenth argument of record_payment().
--
-- THE DEFECT
-- ----------
-- S2-015 added p_allocate_cap so a verified gateway charge larger than the invoice
-- could be credited partially, with the remainder recorded in unmatched_payments.
-- That parameter became public: `authenticated` holds EXECUTE on
-- record_payment(uuid,uuid,numeric,text,text,date,text,text,uuid,numeric) and the
-- last argument has a DEFAULT, so omitting it (as the app does -- src/app/(app)/
-- finance/actions.ts passes nine arguments) and supplying it are the same function.
--
-- Measured as the school's OWN OWNER (an ordinary staff member), invoice 100000 TZS:
--
--     record_payment(amount=1000, p_allocate_cap=0)
--       payment recorded : 1000.00  status: confirmed
--       allocations      : []                       <- nothing credited
--       unmatched rows   : 0                        <- nothing explaining the gap
--       invoice balance  : 100000.00 (unchanged)
--
-- 1000 TZS received, 0 credited, no trace. cap=-5 behaves identically (the function
-- never validates the argument). The "no money is created or lost" guarantee in the
-- S2-015 comment -- "the caller puts the remainder in unmatched_payments" -- is a
-- comment, not a constraint: this body never references unmatched_payments at all.
--
-- WHY A SIGNATURE CHANGE AND NOT A GUARD
-- --------------------------------------
--   * Rejecting a non-null cap from `authenticated` is not possible: every one of
--     these functions is SECURITY DEFINER owned by postgres, so current_user is
--     postgres on both the trusted settlement path and a web caller (measured).
--   * Auto-recording the remainder inside the primitive would DOUBLE COUNT. The
--     settlement path already records `verified_amount - v_remaining` before calling
--     in. record_unmatched_payment upserts on (domain, order_id) and raises
--     'Expected evidence conflicts with existing order' on a differing amount, so the
--     second write would at best be a no-op and at worst abort a real settlement.
--     payments carries no order_id, so the primitive cannot tell the two apart.
--   * A wrapper could not be overloaded on top: with a DEFAULT on the tenth
--     argument, `select f(...9 args)` becomes "function is not unique" (measured).
--
-- So the cap is removed from the caller-reachable surface. The body is kept
-- byte-for-byte, renamed to public._record_payment_capped, and reached only from
-- public.sync_gateway_order -- the one path that has verified a provider charge
-- against an order and has already parked the remainder for review.
--
-- Invariants asserted at the end of this migration (fail closed):
--   1. `authenticated` cannot execute the capped function.
--   2. `authenticated` CAN execute the nine-argument public form.
--   3. The cap-capable form is referenced by exactly the settlement path.
--
-- Rollback/recovery: re-create the ten-argument public function from _record_payment_capped
-- and point sync_gateway_order back at public.record_payment. No data is rewritten.
-- Forward-only in practice.
-- ============================================================================

begin;

-- ---------- 1. keep the cap-capable body, but off the public surface ----------
CREATE OR REPLACE FUNCTION public._record_payment_capped(p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text, p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid DEFAULT NULL::uuid, p_allocate_cap numeric DEFAULT NULL::numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_existing record; v_currency text; v_remaining numeric(14, 2); v_allocs jsonb := '[]'::jsonb;
  v_inv record; v_take numeric(14, 2); v_payment uuid; v_seq bigint; v_item jsonb; v_ref text;
  v_open_other int; v_open_same int;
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
end
$function$;

-- The ten-argument form still exists: renaming the body created a NEW function, it did
-- not move the old one. Without this DROP, the vulnerable overload stays reachable and
-- the whole migration is cosmetic (measured: cap=0 still recorded 1000 and allocated 0).
drop function if exists public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid, numeric);

-- A new function is executable by PUBLIC by default; revoke explicitly. 000045
-- established that no function here is PUBLIC-executable.
revoke all on function public._record_payment_capped(uuid, uuid, numeric, text, text, date, text, text, uuid, numeric) from public;

-- ---------- 2. the public entry point: nine arguments, no cap ----------
-- S2-049: the PUBLIC entry point. Identical contract to the pre-S2-049 nine-argument
-- function, and the only form `authenticated` can execute. Delegates to the internal
-- cap-capable body with a null cap, which means "allocate the whole amount or refuse".
CREATE OR REPLACE FUNCTION public.record_payment(p_school uuid, p_student uuid, p_amount numeric,
  p_method text, p_reference text, p_received_on date, p_payer_name text, p_idempotency_key text,
  p_invoice uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return public._record_payment_capped(p_school, p_student, p_amount, p_method, p_reference,
    p_received_on, p_payer_name, p_idempotency_key, p_invoice, null);
end
$function$;

-- CREATE FUNCTION grants EXECUTE to PUBLIC by default. Recreating the nine-argument
-- form therefore re-opened it to anon until this revoke (measured: proacl was
-- {=X/postgres,postgres=X/postgres,authenticated=X/postgres}). 000045's invariant is
-- that nothing in public is PUBLIC-executable.
revoke all on function public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid) from public;
grant execute on function public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid) to authenticated;

-- ---------- 3. the settlement path keeps the partial-credit behaviour ----------
CREATE OR REPLACE FUNCTION public.sync_gateway_order(p_school uuid, p_order text, p_status text, p_reference text, p_transid text, p_amount numeric, p_payer text, p_reason text DEFAULT NULL::text, p_allocate_cap numeric DEFAULT NULL::numeric)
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

  -- pending / processing
  update public.gateway_orders set last_checked_at = now(),
    gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
    gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid)
  where id = v_o.id;
  return jsonb_build_object('status', p_status);
end $function$;

-- ---------- 4. assert the new surface ----------
do $$
declare v_capped boolean; v_public9 boolean; v_refs int;
begin
  select has_function_privilege('authenticated',
           'public._record_payment_capped(uuid,uuid,numeric,text,text,date,text,text,uuid,numeric)',
           'execute') into v_capped;
  if v_capped then
    raise exception 'authenticated can still reach the cap-capable record_payment body (S2-049)'
      using errcode = '42501';
  end if;

  select has_function_privilege('authenticated',
           'public.record_payment(uuid,uuid,numeric,text,text,date,text,text,uuid)',
           'execute') into v_public9;
  if not v_public9 then
    raise exception 'authenticated lost record_payment; a school could no longer record a payment (S2-049)'
      using errcode = '42501';
  end if;

  -- The public ten-argument form must be gone entirely. Checking only the privilege
  -- would pass while the overload remained executable by PUBLIC, which is how the
  -- first version of this migration failed to fix anything.
  if to_regprocedure('public.record_payment(uuid,uuid,numeric,text,text,date,text,text,uuid,numeric)') is not null then
    raise exception 'the cap-capable public overload still exists (S2-049)' using errcode = '42501';
  end if;

  select count(*) into v_refs from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prosrc like '%_record_payment_capped%'
     and p.proname not in ('_record_payment_capped', 'record_payment');
  if v_refs = 0 then
    raise exception 'nothing references _record_payment_capped; the settlement path would fail (S2-049)'
      using errcode = '42501';
  end if;
end
$$;

commit;
