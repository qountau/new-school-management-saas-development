-- S2-055: backdated money silently rewrites a closed month, and nothing records that it
-- was backdated.
--
-- S2-054 stopped money being dated in the FUTURE. The other half was left open on purpose
-- ("Known remaining gaps: no period close"), so the same cashier can do this instead:
--
--   record_payment(..., p_received_on => '2026-03-15', 900000, 'cash')   -> ACCEPTED
--   March 2026 report                                                     -> 900000
--   today's cash report                                                   -> 0
--   audit row for the insert: action='insert', metadata = {}
--
-- The school's March report is now different from the March report it already issued, the
-- money is in no current period, and the audit trail says only that a payment was created
-- -- not that it was created today for a date two quarters ago. That is the "shift the
-- payment period" move S2-054 was about, just in the other direction.
--
-- A full period close (immutable, operator-approved reporting locks) is a product feature,
-- not a silent repair. What the books MUST do in the meantime is refuse to let a backdated
-- entry pretend to be contemporaneous. So:
--
--   1. money dated before the school's local today must be justified in words -- the same
--      contract `void_invoice`, `adjust_invoice` and `reverse_payment` already impose for
--      any correction. A cashier taking money at the counter passes no date at all; only a
--      correction needs a reason.
--   2. the reason is stored on the row and the audit entry records how many days back it
--      was dated, so the March report can be explained by looking at March, not by proxying
--      through the row's created_at.
--
-- What is intentionally NOT done: refusing the write. A school must be able to enter the
-- fees it collected on Saturday when the office opens on Monday, and a school that migrates
-- mid-year must be able to load its history. The control is disclosure, not blockage --
-- there is no silent path, which is the property the user asked for.
--
-- Signatures are unchanged: `_record_payment_capped` keeps its parameters and defaults so
-- the wrapper, `record_payment` and every existing caller keep working. The reason is
-- carried on the session (`app.money_backdate_reason`), set transaction-locally by an
-- overload of `record_payment` -- the same pattern `sync_gateway_order` already uses to
-- pass an actor through to the primitive.
--
-- Rollback: restore _record_payment_capped from 20261203000072_money_cannot_be_dated_future.sql
-- and drop the backdate_reason column (nullable, additive, so a plain drop is safe).

-- ------------------------------------------------------------- storage ----
alter table public.payments add column if not exists backdate_reason text;
alter table public.payments drop constraint if exists payments_backdate_reason_check;
alter table public.payments add constraint payments_backdate_reason_check
  check (backdate_reason is null or char_length(btrim(backdate_reason)) between 5 and 300);

comment on column public.payments.backdate_reason is
  'S2-055: why this money is dated before the day it was entered. NULL means it was booked on its own date.';

-- The ledger tables are SELECT-only for the app role; the column adds nothing to that.
revoke update (backdate_reason) on public.payments from authenticated;

-- ------------------------------------------------------- how it is carried ----
-- NO new function and NO extra parameter. `record_payment` keeps exactly one signature:
-- S2-049 closed a defect where a ten-argument `record_payment` accepted an allocation cap,
-- and its regression test now pins that `record_payment(..., null, <cap>)` resolves to no
-- function at all (42883). Adding a tenth parameter would silently make that call resolve
-- again. The web action therefore sets `app.money_backdate_reason` on its own transaction
-- (the same connection `withUser` holds) before calling the ordinary nine-argument
-- `record_payment`, and `sync_gateway_order` remains the only caller that can pass a cap.
--
-- A caller that sets no reason is refused when the date is in the past. A caller that sets
-- a reason is recorded with it. Either way nothing is silent.

-- ------------------------------------------------------------ primitive ----
create or replace function public._record_payment_capped(
  p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text,
  p_received_on date, p_payer_name text, p_idempotency_key text,
  p_invoice uuid default null, p_allocate_cap numeric default null
) returns uuid
language plpgsql
security definer
set search_path to ''
as $function$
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

  -- S2-055: money dated before today is a correction, and must say so.
  v_on := coalesce(p_received_on, current_date);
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
          coalesce(p_received_on, current_date), p_idempotency_key, auth.uid(), v_reason)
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

revoke all on function public._record_payment_capped(uuid, uuid, numeric, text, text, date, text, text, uuid, numeric) from public;
