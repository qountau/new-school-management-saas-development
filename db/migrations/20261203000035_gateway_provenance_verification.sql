-- ============================================================================
-- Section 1 / cycle R4 — finding S1-014
--
-- record_payment() decided that a payment had been "confirmed by the payment
-- gateway" purely from the CLIENT-SUPPLIED idempotency key prefix:
--
--     if p_idempotency_key like 'gwo:%' then
--       insert into public.payment_verifications (... 'Confirmed by the payment gateway');
--     end if;
--
-- The key is an ordinary form field (src/components/ui/Form.tsx IdempotencyKey)
-- and mirrors straight into the RPC argument, so ANY member holding only
-- finance.record_payment could mint a payment that the finance screens render
-- as verified (src/dal/finance.ts listPayments / paymentVerification), bypassing
-- the maker–checker rule enforced by verify_payment().
--
-- Proven before the fix (custom "cashier" role: finance.record_payment,
-- finance.view, students.view only):
--   record_payment(..., 'gwo:forged-order-123')
--     -> payment_verifications {verified_by = recorder, note = 'Confirmed by the payment gateway'}
--     -> select count(*) from gateway_orders where order_id = 'forged-order-123'  ->  0
--
-- The fix replaces the string prefix with real provenance: a payment counts as
-- gateway-confirmed only when a settlement token that the gateway path issued
-- (issue_settlement_token -> settle_verified_gateway_order -> sync_gateway_order)
-- carries the very (school, order, amount, currency) being recorded and has not
-- already been spent. Those tokens can only be minted by the webhook/worker
-- roles, never by a tenant. The invariant is enforced on the table itself, so
-- every future writer of public.payments inherits it.
-- ============================================================================

-- The token is the credential for this decision, so record which payment used it.
alter table public.settlement_verifications
  add column if not exists verified_payment_id uuid references public.payments (id);

create or replace function public.payments_gateway_provenance_only()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token text;
begin
  -- A 'gwo:' key claims gateway provenance. Provenance must be proven by a
  -- settlement token issued out-of-band for this exact order and amount.
  if new.idempotency_key like 'gwo:%' then
    select s.token into v_token
      from public.settlement_verifications s
     where s.domain = 'school_fee'
       and s.school_id = new.school_id
       and s.order_id = substr(new.idempotency_key, 5)
       and s.verified_amount = new.amount
       and s.verified_currency = new.currency
       and s.consumed
       and s.verified_payment_id is null
     order by s.created_at
     limit 1;

    if v_token is null then
      raise exception 'Unknown gateway settlement for this order'
        using errcode = '22023',
              hint = 'Gateway payments are recorded by the settlement path, not with a client-supplied key.';
    end if;

    update public.settlement_verifications
       set verified_payment_id = new.id
     where token = v_token and verified_payment_id is null;

    insert into public.payment_verifications (payment_id, school_id, verified_by, note)
    values (new.id, new.school_id, new.recorded_by, 'Confirmed by the payment gateway');
  end if;
  return new;
end $$;

-- A trigger function needs no EXECUTE grant; keep it out of every role's reach.
revoke all on function public.payments_gateway_provenance_only() from public, anon, authenticated, better_auth_runtime;
drop trigger if exists payments_gateway_provenance_only on public.payments;
create trigger payments_gateway_provenance_only
  after insert on public.payments
  for each row execute function public.payments_gateway_provenance_only();

-- Re-assert the RPC without the client-trusted branch. Behaviour is otherwise
-- unchanged: the trigger above now owns the provenance decision.
create or replace function public.record_payment(p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text, p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid default null::uuid)
returns uuid
language plpgsql
security definer
set search_path to ''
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
  select id, student_id, amount into v_existing from public.payments
    where school_id = p_school and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.student_id <> p_student or v_existing.amount <> p_amount then
      raise exception 'Idempotency key was already used for a different payment' using errcode = '22023';
    end if;
    return v_existing.id;
  end if;

  if not exists (select 1 from public.students where school_id = p_school and id = p_student) then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;
  if v_ref is not null and exists (select 1 from public.payments where school_id = p_school and method = p_method and lower(reference) = lower(v_ref)) then
    raise exception 'That % reference has already been used for another payment', replace(p_method, '_', ' ') using errcode = '22023';
  end if;
  select currency into v_currency from public.school_settings where school_id = p_school;

  perform 1 from public.invoices i
    where i.school_id = p_school and i.student_id = p_student and i.status = 'issued' and (p_invoice is null or i.id = p_invoice)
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
