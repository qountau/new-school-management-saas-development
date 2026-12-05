-- S2-044 — the S2-043 guard only closed the UPDATE door; a mixed-currency invoice can
-- still be created through INSERT, and it produces the same false "exceeds the balance".
--
-- THE DEFECT
-- ----------
-- 20261203000066 refuses to change a school's currency once money exists. That guards
-- the settings path. It does not guard the money path: nothing checks that an invoice's
-- currency agrees with the school's, so any caller that supplies a literal currency can
-- create a mixed-currency ledger directly.
--
-- MEASURED
-- --------
-- School on TZS, one invoice inserted with currency 'USD' and total 100.00:
--
--     invoice inserted in USD while school is TZS: true
--     outstanding invoices: [{"currency":"USD","b":"100.00"}]
--     payment of 100 (the exact outstanding amount) ->
--       22023: Payment exceeds the outstanding balance by 100.00
--
-- The payment is for exactly what is owed, and the system says it exceeds the balance.
-- That is a lie with a specific cost: it points the operator at the amount, the invoice
-- and the student, and never at the currency. S2-043 had the same symptom from the other
-- direction, which is why the message is fixed here once, at the source.
--
-- WHY THE INVOICE CURRENCY MUST EQUAL THE SCHOOL'S
-- -------------------------------------------------
-- A school's invoices are presented to one payer population in one currency, and
-- record_payment derives the payment currency from school_settings. A school that
-- genuinely needs a second currency needs a second school record (which is also what
-- S2-043's refusal hint says). Allowing a mixed ledger inside one school means balances
-- that cannot be summed, aged or reconciled, and a payment path that can never settle
-- them.
--
-- HOW
-- ---
-- invoices_set_school_currency() BEFORE INSERT OR UPDATE OF currency on public.invoices
-- forces `new.currency := school_settings.currency` rather than raising.
--
-- That choice is deliberate and is the safer one:
--   * every existing INSERT site is already correct (the invoice engine and the gateway
--     path both write the school's currency), so they are unaffected;
--   * it is SELF-HEALING for callers that pass a wrong literal — the row is stored
--     correctly instead of the call failing, so no legitimate billing run is broken by a
--     stricter check;
--   * it is idempotent, so a re-run or a backfill cannot drift.
--
-- A PAYMENT IS DELIBERATELY NOT GUARDED, and that is a correction made during this
-- work: an earlier draft refused a payment whose currency differed from the school's.
-- The existing suite caught it, and it was the draft that was wrong. Money that really
-- arrived in another currency must still be RECORDED — that is the S2-001/S2-015 rule.
-- public.unmatched_payments.reason already includes 'currency_mismatch', which exists
-- precisely so such a payment can be parked for review instead of being thrown away.
-- Refusing the INSERT would have meant creating the very defect this section exists to
-- prevent: a real charge with no record. The mixed-ledger problem is solved where it
-- starts — at the invoice — not by rejecting the evidence.
--
-- WHAT IS NOT CHANGED
-- -------------------
-- invoices_guard and payments_guard still forbid editing an issued invoice's or a
-- confirmed payment's currency; the new triggers run BEFORE those columns are compared,
-- so the protected behaviour is untouched. Platform subscriptions, gateway orders and
-- expenses keep their own currency columns; this migration scopes itself to the school
-- fee ledger, which is where the unpayable-invoice defect lives.
--
-- Rollback: drop the invoice trigger and its function, and (to undo the message change)
-- restore record_payment from 20261130000013. Nothing is rewritten, so rollback is
-- lossless. Existing mixed-currency rows are only REPORTED, never modified.

-- 1. An invoice always carries its school's currency. -----------------------------------
create or replace function public.invoices_set_school_currency() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_currency text;
begin
  select ss.currency into v_currency
    from public.school_settings ss where ss.school_id = new.school_id;

  if v_currency is null then
    raise exception 'School % has no settings row, so an invoice cannot be denominated',
      new.school_id using errcode = 'P0002',
      hint = 'Create the school_settings row before billing.';
  end if;

  if new.currency is distinct from v_currency then
    raise notice
      'S2-044: invoice % was supplied in % and stored in the school currency %.',
      new.invoice_number, new.currency, v_currency;
    new.currency := v_currency;
  end if;
  return new;
end $$;

comment on function public.invoices_set_school_currency() is
  'S2-044: an invoice is always denominated in its school''s currency. Forces the column '
  'rather than raising, so a caller that passes the wrong literal is corrected instead '
  'of breaking a billing run, and mixed-currency ledgers cannot be created.';

revoke all on function public.invoices_set_school_currency() from public, anon, authenticated;

drop trigger if exists invoices_set_school_currency on public.invoices;
create trigger invoices_set_school_currency
  before insert or update of currency on public.invoices
  for each row execute function public.invoices_set_school_currency();

-- 2. Make the payment error truthful. --------------------------------------------------
-- record_payment's allocation loop filters `b.currency = v_currency`. When no invoice
-- matches, it reports the entire amount as "exceeding the outstanding balance", which
-- is false whenever the real cause is a currency mismatch. This replaces the function
-- with the SAME body except that the unallocatable case is diagnosed and named.
--
-- The signature is reproduced exactly as it exists in the database (RETURNS uuid, with
-- both trailing parameters defaulted) -- an earlier draft of this migration got the
-- return type wrong and was correctly refused by PostgreSQL with "cannot change return
-- type of existing function". Nothing else differs from the live definition.
create or replace function public.record_payment(
  p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text,
  p_received_on date, p_payer_name text, p_idempotency_key text,
  p_invoice uuid default null, p_allocate_cap numeric default null
) returns uuid
language plpgsql security definer set search_path = '' as $function$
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

revoke all on function public.record_payment(uuid,uuid,numeric,text,text,date,text,text,uuid,numeric)
  from public, anon;
grant execute on function public.record_payment(uuid,uuid,numeric,text,text,date,text,text,uuid,numeric)
  to authenticated;

-- 3. Report, do not repair. ------------------------------------------------------------
do $do$
declare
  v_count int;
  v_names text;
begin
  select count(*), string_agg(distinct s.name, ', ')
    into v_count, v_names
    from public.invoices i
    join public.schools s on s.id = i.school_id
    join public.school_settings ss on ss.school_id = i.school_id
   where i.currency <> ss.currency;

  if v_count > 0 then
    raise notice
      'S2-044: % invoice(s) already carry a currency that differs from their school''s and '
      'were NOT modified: %. They are unreachable by record_payment until resolved '
      'deliberately.', v_count, left(coalesce(v_names, ''), 400);
  end if;
end $do$;
