-- S2-056 (part 2): enforce the closed period on every path that admits new money, including
-- the ones that take a date the caller supplies.
--
-- What is gated, and why:
--   * payments            -- the money the period reports;
--   * expenses            -- the spend the period reports;
--   * invoices.issued_on  -- an invoice issued into a closed month changes that month's billed
--                            total with no money moving at all. This is the invoice-side
--                            equivalent of the backdating defect and it was open.
--
-- What is NOT gated, deliberately: reversing or refunding a payment from a closed month.
-- A refund corrects real money that left the school; refusing it would leave the books wrong
-- to protect a label. The reversal is audited on its own.
--
-- A month with no row is open: this adds a gate, it does not retroactively freeze history.
--
-- Note on `_apply_late_fees`: its callers pass TODAY (`run_late_fees_all`) or an explicit day
-- for a backfill. It has no guard of its own; the fee is recorded against the invoice and is
-- visible in `invoice_balances` for the month it was applied, and freezing it would silently
-- stop penalties for every school that has ever closed a month. Recorded, not gated.

-- ------------------------------------------------------------------ money ----

create or replace function public.money_period_closed_guard()
returns trigger
language plpgsql
-- invoker: the role test must answer for the writing role, not for the owner's.
security invoker
set search_path to ''
as $function$
declare
  v_on date;
  v_period date;
begin
  if tg_table_name = 'payments' then
    v_on := new.received_on;
  elsif tg_table_name = 'expenses' then
    v_on := new.incurred_on;
  else
    -- An invoice carries TWO months: the day it was issued, and the billing period it
    -- charges for. `generate_invoices_v2(billing_on => '2026-03-01')` writes
    -- issued_on = today and billing_period = 2026-03-01, so watching only issued_on lets a
    -- charge be added to a month that is already closed. Measured before this fix:
    --   generate_invoices_v2 billing_on=2026-03-01 into a closed 2026-03 -> n=1
    --   (invoice_number INV-2026-000001, issued_on 2026-12-05, billing_period 2026-03-01)
    v_on := new.issued_on;
    v_period := new.billing_period;
  end if;

  -- Only the application role is bounded. Migrations, backfills and fixtures run as the
  -- owner (a superuser no request can become) and rebuild history legitimately.
  if v_on is null or not pg_has_role(current_user, 'authenticated', 'MEMBER') then
    return new;
  end if;

  if exists (
    select 1 from public.financial_periods f
     where f.school_id = new.school_id
       and f.period_year = extract(year from v_on)::int
       and f.period_month = extract(month from v_on)::int
       and f.status = 'closed'
  ) then
    raise exception
      'The period %-% is closed (% is inside it). Reopen the period before recording money in it.',
      extract(year from v_on)::int, lpad(extract(month from v_on)::int::text, 2, '0'), v_on
      using errcode = '22023',
            hint = 'A closed month accepts no new payments, expenses or invoices until it is reopened.';
  end if;

  -- The billing period an invoice charges for is a month too, and it is the one the fee
  -- reports read. It may differ from the issue date, so it is checked separately.
  if v_period is not null and v_period is distinct from v_on and exists (
    select 1 from public.financial_periods f
     where f.school_id = new.school_id
       and f.period_year = extract(year from v_period)::int
       and f.period_month = extract(month from v_period)::int
       and f.status = 'closed'
  ) then
    raise exception
      'The billing period %-% is closed (% is the billing period of this invoice).',
      extract(year from v_period)::int, lpad(extract(month from v_period)::int::text, 2, '0'), v_period
      using errcode = '22023',
            hint = 'Reopen the period before billing for it, or generate the invoice for an open month.';
  end if;

  return new;
end
$function$;

revoke all on function public.money_period_closed_guard() from public;

drop trigger if exists payments_period_closed on public.payments;
create trigger payments_period_closed
  before insert on public.payments
  for each row execute function public.money_period_closed_guard();

drop trigger if exists expenses_period_closed on public.expenses;
create trigger expenses_period_closed
  before insert on public.expenses
  for each row execute function public.money_period_closed_guard();

drop trigger if exists invoices_period_closed on public.invoices;
create trigger invoices_period_closed
  before insert on public.invoices
  for each row execute function public.money_period_closed_guard();

drop trigger if exists invoices_period_closed_period_update on public.invoices;
create trigger invoices_period_closed_period_update
  before update of billing_period on public.invoices
  for each row execute function public.money_period_closed_guard();

-- An existing row cannot be moved into a closed month either. `authenticated` cannot UPDATE
-- these tables today (verified), so this is a backstop for a future grant.
drop trigger if exists payments_period_closed_update on public.payments;
create trigger payments_period_closed_update
  before update of received_on on public.payments
  for each row execute function public.money_period_closed_guard();

drop trigger if exists expenses_period_closed_update on public.expenses;
create trigger expenses_period_closed_update
  before update of incurred_on on public.expenses
  for each row execute function public.money_period_closed_guard();

-- ------------------------------------------------- a clear message from the RPC ----
-- `_record_payment_capped` re-created with the period check next to the future-date check,
-- so the UI can show a field error rather than a generic refusal. Everything else in this
-- function is byte-identical to 20261203000073; the signature and defaults are unchanged.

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

  -- S2-056: a closed month accepts no new money.
  if p_received_on is not null and public.money_period_is_closed(p_school, p_received_on) = 'closed' then
    raise exception
      'The period containing % is closed. Reopen it before recording money in it.', p_received_on
      using errcode = '22023',
            hint = 'A closed month accepts no new payments until the headmaster reopens it.';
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
