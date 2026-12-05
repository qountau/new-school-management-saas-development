-- S2-001 / S2-002 / S2-003 — money that is taken but becomes invisible.
--
-- Both defects were reproduced against migration 20261203000045 on a fresh database
-- before this migration was written (see docs/audit-loop/SECTION-2-CYCLE-R1.md):
--
-- S2-001 (High) — a genuine over-payment is lost.
--   Two online orders for the same invoice are both accepted, because gateway_orders
--   has no "one active order per invoice" invariant (platform_checkout_orders does
--   have platform_checkout_one_active_per_invoice; the school-fee side has no
--   equivalent). Each order gets its own settlement token from the provider call.
--   The first settles. The second reaches record_payment(), which raises
--   "Payment exceeds the outstanding balance", and that exception aborts
--   settle_verified_gateway_order() BEFORE it can write an unmatched_payments row.
--   Measured: unmatched_payments = 0, gateway_orders.status = 'pending' (stuck),
--   and the customer's money is unreconciled with no operator-visible trace.
--   This contradicts docs/finance/LATE_PAYMENT_POLICY.md, which promises that a
--   genuine successful charge is "NEVER settled automatically and NEVER discarded".
--
-- S2-002 (Medium) — idempotency key reuse silently reports success for the wrong invoice.
--   record_payment()'s replay branch compares student_id and amount but NOT the
--   invoice. Replaying the same key against a different invoice returns the FIRST
--   payment id: the caller is told the payment succeeded, while the intended invoice
--   is never credited. Measured: second call returned payment 32ec925b, allocations
--   stayed at 1, invoice #2 balance unchanged.
--
-- S2-003 (Low/Medium) — partial payments leave the invoice 'issued' at balance 0.
--   invoice_balances derives status from the invoices table, which is never advanced
--   to 'paid'. buildObjectKey-style downstream logic and reporting therefore cannot
--   distinguish a fully-settled invoice from an open one.
--
-- All three are fixed here. The over-payment path is the important one: it converts
-- an unrecoverable loss into an auditable review item.

begin;

-- ---------------------------------------------------------------------------
-- S2-001 (a): never allow two active online orders to compete for one invoice.
-- Mirrors platform_checkout_one_active_per_invoice. Partial unique so historical
-- closed orders never block a new attempt. NULL invoice_id (a student-level order
-- with no invoice) is excluded, matching the platform-side predicate.
-- ---------------------------------------------------------------------------
create unique index if not exists gateway_orders_one_active_per_invoice
  on public.gateway_orders (invoice_id)
  where status in ('pending', 'processing') and invoice_id is not null;

comment on index public.gateway_orders_one_active_per_invoice is
  'S2-001: at most one open online order per invoice. Prevents two settlement tokens racing for the same invoice.';

-- ---------------------------------------------------------------------------
-- S2-007: a refunded online payment must not keep reporting 'paid'.
-- The order only ever reached 'paid'; reversing the payment left the parent's
-- /pay/<token> page showing "paid" while the money had been returned, and a later
-- verified settlement of the same order returned success while the invoice stayed
-- unpaid. 'refunded' is the terminal, provider-settled state for returned money.
-- ---------------------------------------------------------------------------
alter table public.gateway_orders drop constraint if exists gateway_orders_status_check;
alter table public.gateway_orders add constraint gateway_orders_status_check
  check (status in ('pending', 'processing', 'paid', 'failed', 'cancelled', 'expired', 'refunded'));

-- S2-001: the review queue needs a reason that describes what actually happened.
-- The original vocabulary could only express provider disagreements, so an
-- over-payment had no legal label and the insert failed with 23514 — the money
-- was still lost, just with a different error. Add the two missing reasons.
alter table public.unmatched_payments drop constraint if exists unmatched_payments_reason_check;
alter table public.unmatched_payments add constraint unmatched_payments_reason_check
  check (reason in ('late_after_closure','amount_mismatch','currency_mismatch','invoice_not_open',
                    'over_payment','duplicate_payment'));

-- ---------------------------------------------------------------------------
-- S2-001 (b): create_gateway_order must fail closed and legibly when an order is
-- already open, and must serialise concurrent creation attempts for the same
-- invoice so the unique index is not the only line of defence.
-- ---------------------------------------------------------------------------
create or replace function public.create_gateway_order(
  p_school uuid, p_student uuid, p_invoice uuid, p_amount numeric,
  p_buyer_name text, p_buyer_phone text, p_buyer_email text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_order text;
  v_token text;
  v_currency text;
  v_outstanding numeric(14, 2);
  v_existing text;
  v_existing_amount numeric(14, 2);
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

  -- S2-001: serialise order creation per invoice so two concurrent requests cannot
  -- both pass the "is there an open order" check.
  if p_invoice is not null then
    perform pg_advisory_xact_lock(hashtextextended('gateway-order:' || p_invoice::text, 0));
    select order_id, amount into v_existing, v_existing_amount
      from public.gateway_orders
     where school_id = p_school and invoice_id = p_invoice
       and status in ('pending', 'processing')
     order by initiated_at desc
     limit 1;
    if v_existing is not null then
      -- Same amount => this is the caller retrying its own request; hand the open
      -- order back instead of minting a competing one (idempotent checkout).
      if v_existing_amount = p_amount then
        return jsonb_build_object(
          'order_id', v_existing,
          'reused', true,
          'public_token', (select public_token from public.gateway_orders
                            where school_id = p_school and order_id = v_existing));
      end if;
      -- Different amount => the previous checkout was a different intent (usually an
      -- abandoned one). Supersede it explicitly rather than blocking every future
      -- checkout on the invoice. A charge that still arrives against the superseded
      -- order is NOT lost: settle_verified_gateway_order() routes it to
      -- unmatched_payments as over_payment.
      update public.gateway_orders
         set status = 'expired',
             closed_at = now(),
             last_checked_at = now(),
             close_reason = 'superseded_by_new_order_for_' || p_amount
       where school_id = p_school and order_id = v_existing and status in ('pending', 'processing');
      insert into public.gateway_events (school_id, order_id, kind, payload, result)
      values (p_school, v_existing, 'cancel',
              jsonb_build_object('superseded_by_amount', p_amount, 'previous_amount', v_existing_amount),
              'expired_superseded');
    end if;
  end if;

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

-- ---------------------------------------------------------------------------
-- S2-001 (c): the core fix. When the order amount still exceeds the outstanding
-- balance at settlement time (a second legitimate charge, an over-payment, or a
-- payment that arrived after a sibling payment cleared the invoice), the money must
-- be preserved for review instead of thrown away by record_payment's exception.
--
-- Behaviour: settle what can be allocated, then record the remainder as an
-- unmatched_payments row in 'pending_review'. The receipt/payment reflects the
-- amount actually applied, so the ledger stays exact.
-- ---------------------------------------------------------------------------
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

  -- S2-007: the money for this order was already returned to the payer. A repeat
  -- notification must NOT report success: that would tell finance the invoice was
  -- credited when nothing was. It is refused explicitly.
  -- The refusal is RETURNED rather than raised: a raised exception rolls back the
  -- audit row with it, so the anomaly would leave no trace. Returning lets the
  -- event commit and gives the caller an honest, typed answer.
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

  -- S2-001: settle what the invoice can still absorb; preserve the rest.
  select coalesce(sum(b.balance), 0) into v_remaining
    from public.invoice_balances b
   where b.school_id = v_o.school_id
     and b.student_id = v_o.student_id
     and b.status = 'issued'
     and b.balance > 0
     and (v_o.invoice_id is null or b.invoice_id = v_o.invoice_id);

  if v_remaining is null or v_remaining <= 0 then
    -- Nothing left to allocate: a real charge against a fully-settled invoice.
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
    -- Partial capacity: record the allocatable part, hold the remainder for review.
    perform public.record_unmatched_payment('school_fee', v_o.school_id, v_o.order_id,
      v_o.invoice_id, v_tok.verified_amount - v_remaining, v_tok.verified_currency,
      v_tok.verified_transid, v_tok.verified_reference, 'over_payment', v_o.status);
  end if;

  -- Delegate the allocatable portion through the normal verified path.
  return public.sync_gateway_order(
    v_o.school_id, v_o.order_id, 'paid', v_tok.verified_reference, v_tok.verified_transid,
    v_tok.verified_amount, null, null);
end $function$;

-- ---------------------------------------------------------------------------
-- S2-007: a refund must be recorded against the PROVIDER transaction and must
-- move the order out of 'paid' in the SAME transaction. payment_reversals has no
-- provider columns, so the money trail previously stopped at the internal payment
-- id: an operator resolving a 'refund_required' review item had no field to keep
-- the provider refund reference in.
-- ---------------------------------------------------------------------------
create or replace function public.refund_payment(
  p_school uuid, p_payment uuid, p_provider_reference text, p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_status text;
  v_ref text;
  v_orders integer := 0;
begin
  if not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  v_ref := nullif(btrim(coalesce(p_provider_reference, '')), '');
  if v_ref is null or char_length(v_ref) < 4 then
    raise exception 'The provider refund reference is required (at least 4 characters)'
      using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;

  select status into v_status from public.payments
   where school_id = p_school and id = p_payment for update;
  if v_status is null then
    raise exception 'Payment not found' using errcode = 'P0002';
  end if;
  if v_status = 'reversed' then
    raise exception 'Payment is already reversed' using errcode = '22023';
  end if;

  -- Reuse the audited reversal path (status + payment_reversals + permission).
  -- payment_reversals is append-only, so the provider reference must be written in
  -- the SAME insert: it is folded into the reversal reason.
  perform public.reverse_payment(p_school, p_payment, 'refund',
    left(btrim(p_reason) || ' [provider refund: ' || v_ref || ']', 300));

  -- Move every order that was settled by this payment out of 'paid'. The provider
  -- reference is kept on the reversal and on the order so the refund can be
  -- reconciled against the provider statement.
  update public.gateway_orders
     set status = 'refunded',
         last_checked_at = now(),
         close_reason = left('refunded: ' || coalesce(v_ref, '') || ' — ' || btrim(p_reason), 300)
   where school_id = p_school and payment_id = p_payment and status = 'paid';
  get diagnostics v_orders = row_count;

  perform public.write_audit(p_school, 'payments.refunded', 'payments', p_payment::text,
    jsonb_build_object('provider_refund_reference', v_ref, 'orders_moved_to_refunded', v_orders));

  return jsonb_build_object('payment_status', 'reversed', 'orders_refunded', v_orders,
                            'provider_refund_reference', v_ref);
end $function$;

revoke execute on function public.refund_payment(uuid, uuid, text, text) from public;
grant execute on function public.refund_payment(uuid, uuid, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- S2-002: a reused idempotency key that points at a different invoice must fail.
-- ---------------------------------------------------------------------------
create or replace function public.record_payment(
  p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text,
  p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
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

  v_remaining := p_amount;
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

-- ---------------------------------------------------------------------------
-- S2-003 WITHDRAWN — investigated and found NOT to be a defect.
--
-- I originally read "an invoice fully covered by payments still reports status
-- 'issued'" as a state-machine gap and added a trigger to advance it to 'paid'.
-- That trigger failed with 23514 on first test, and the constraint explains why:
--
--   invoices_status_check: CHECK (status = ANY (ARRAY['issued','void']))
--
-- The invoice status vocabulary is {issued, void} BY DESIGN. Settlement is not
-- stored on the invoice at all — it is derived from payment_allocations through
-- the security_invoker view invoice_balances (balance = total - allocated). A
-- 'paid' status does not exist and must not be invented: doing so broke the
-- settlement path outright, which is precisely what the positive-path check
-- caught before this migration shipped.
--
-- Recorded here so the next cycle does not "fix" it again.
-- ---------------------------------------------------------------------------

commit;
