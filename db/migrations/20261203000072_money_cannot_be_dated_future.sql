-- S2-054: money could be recorded with a date in the future (or buried far in the past).
--
-- `_record_payment_capped` wrote `coalesce(p_received_on, current_date)` with NO bound
-- on p_received_on, and `expenses.incurred_on` had none either. The consequence is the
-- exact "shift the payment period" cheat, and it is one-sided: it costs the school money
-- and hides it, while the student's balance is settled correctly.
--
-- Verified on a fresh migrated database (probe: future-dated cash payment):
--   record_payment(..., p_received_on => '2027-12-31', 900000, 'cash')  -> ACCEPTED
--   report for `received_on <= today`                                   -> 0
--   invoice_balances.paid_amount for that student's invoice             -> 900000
-- A cashier pockets the cash, books the receipt for next year, and this month's
-- cash report shows nothing was taken while the parent's receipt and the child's
-- balance say the fees are paid in full. The same trick hides an expense
-- (`incurred_on` in a later month) or resurrects one in a closed month.
--
-- The dashboard/period reporting is built on these two dates:
--   finance:     sum(amount) where received_on = today  /  date_trunc('month', received_on)
--   expenses:    sum(amount) where date_trunc('month', incurred_on) = date_trunc('month', today)
-- so the date IS the accounting period. There is no period-close table anywhere in the
-- schema, so the date is the only control there is.
--
-- Fix, in the same spirit as S2-026 (one "today" per school, in the school's timezone)
-- and S2-053 (refuse the unauditable write instead of trusting the caller):
--   1. a trigger on public.payments refuses received_on > the school's local today, and
--      received_on earlier than the school's own record (schools.created_at), so money
--      cannot be booked before the tenant existed;
--   2. public.expenses gets the identical trigger on incurred_on.
-- The guard lives in a trigger, not only in the RPC, because `authenticated` may INSERT
-- into public.payments directly (its RLS policy is the provenance rule) and because a
-- future write path must not silently reopen the hole. The RPC additionally raises a
-- clear message so the operator sees a field error rather than a generic violation.
--
-- `current_date` remains correct for "today": it is evaluated in the session timezone,
-- and the guard compares against a school-local date that is >= the UTC date east of
-- Greenwich, so a legitimate current_date write can never be refused. Replaying a
-- specific past day (a backfill, a test) still works.
--
-- Rollback: drop the two triggers and restore _record_payment_capped from
-- db/migrations/20261203000070_payment_allocation_cap_not_public.sql.

-- ---------------------------------------------------------------- payments --

create or replace function public.money_date_not_after_today()
returns trigger
language plpgsql
-- SECURITY INVOKER on purpose: this function only reads. The role test below must answer
-- "who is writing this row", so it must see the writer's role, not the owner's. Inside a
-- SECURITY DEFINER function `current_user` becomes the OWNER, and the predicate then
-- depends on the owner's memberships -- today that is postgres (a member of every role, so
-- the guard still enforces, which is why this is a hardening and not a live bypass), but a
-- future definer function owned by a least-privilege role would be silently exempt.
-- Verified both ways: a definer function writing a future-dated payment is refused under
-- either setting today, and the regression test keeps it that way.
security invoker
set search_path to ''
as $function$
declare
  v_tz text;
  v_today date;
  v_since date;
  v_since_ay date;
  v_on date;
begin
  if tg_table_name = 'payments' then
    v_on := new.received_on;
  else
    v_on := new.incurred_on;
  end if;

  -- Only the application role is bounded. Migrations, backfills and test fixtures run as
  -- the owner (a superuser, which no application request can become) and can legitimately
  -- rebuild history; `authenticated` is the only role an end user can act as.
  if v_on is null or not pg_has_role(current_user, 'authenticated', 'MEMBER') then
    return new;
  end if;

  select st.timezone, st.created_at::date
    into v_tz, v_since
    from public.school_settings st
   where st.school_id = new.school_id;
  if v_tz is null then
    -- A school whose settings row is missing (a partially migrated tenant) still gets a
    -- bound: public.schools has no timezone column, so fall back to the platform default
    -- rather than to the caller's session timezone.
    select coalesce(st.timezone, 'Africa/Dar_es_Salaam'), s.created_at::date
      into v_tz, v_since
      from public.schools s
      left join public.school_settings st on st.school_id = s.id
     where s.id = new.school_id;
  end if;
  v_tz := coalesce(v_tz, 'Africa/Dar_es_Salaam');
  v_today := (now() at time zone v_tz)::date;

  -- The lower bound is the school's own accounting, not its row in this database: a school
  -- that joins in December must still be able to enter the fees it collected since its
  -- academic year began. Only a date before the earliest academic year (or, before any
  -- year exists, before the tenant itself) is a typo being masqueraded as history.
  select min(a.starts_on) into v_since_ay
    from public.academic_years a where a.school_id = new.school_id;
  if v_since_ay is not null then
    v_since := least(v_since, v_since_ay);
  end if;

  if v_on > v_today then
    raise exception
      'Money cannot be recorded for a future date (% is after today, % in this school''s timezone). '
      'Dating money ahead of the day it was received moves it out of the period it belongs to.',
      v_on, v_today
      using errcode = '22023',
            hint = 'Record the payment or expense on the day the money actually moved.';
  end if;

  if v_since is not null and v_on < v_since then
    raise exception
      'Money cannot be dated before this school''s accounting begins (% is before %).',
      v_on, v_since
      using errcode = '22023',
            hint = 'Check the date: a typo in the year silently moves money into another period.';
  end if;

  return new;
end
$function$;

drop trigger if exists payments_date_not_in_future on public.payments;
create trigger payments_date_not_in_future
  before insert or update of received_on on public.payments
  for each row execute function public.money_date_not_after_today();

drop trigger if exists expenses_date_not_in_future on public.expenses;
create trigger expenses_date_not_in_future
  before insert or update of incurred_on on public.expenses
  for each row execute function public.money_date_not_after_today();

-- The trigger function is reachable only through the triggers above.
revoke all on function public.money_date_not_after_today() from public;

-- --------------------------------------------- clear message from the RPCs --
-- Re-created verbatim from 20261203000070_payment_allocation_cap_not_public.sql with the
-- date check added, so the UI can map it to a field error instead of a constraint noise.
-- Signature, security, search_path, privilege grants and every S2-002/S2-015/S2-044
-- guard are preserved.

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

  -- S2-054: the date the money is booked under is the accounting period. Refuse a future
  -- one here (before the idempotency lookup, so a bad date cannot be masked by a replay)
  -- with a message the UI can turn into a field error. The trigger below is the backstop.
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

revoke all on function public._record_payment_capped(uuid, uuid, numeric, text, text, date, text, text, uuid, numeric) from public;
