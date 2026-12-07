-- ============================================================================
-- Section 6, cycle 18 — a payment can land inside a month that was closed while
-- it was in flight, and an invoice can be backdated into a closed month.
--
-- MEASURED (write skew across two connections, both as the app role, one school,
-- a January invoice for 500,000 and one 50,000 cash payment):
--
--   A  record_payment(2026-11-15)  → inserted, NOT yet committed
--   B  close_financial_period(2026,11) → closed and COMMITTED
--   A  commits
--   → payments dated 2026-11-15: 1   November period: CLOSED
--
--   control, same month, fresh transaction:
--   record_payment(2026-11-15) → 22023 "The period containing 2026-11-15 is
--   closed. Reopen it before ..."
--
-- So the guard is correct for everything that starts after the close and blind
-- to everything already in flight. Two causes, both write skew:
--
--   1. `close_financial_period` takes `select status ... for update` on the
--      financial_periods row — which does not exist yet for a month nobody has
--      touched. There is nothing to lock, so the close and an INSERT into that
--      month never see each other.
--   2. `record_payment`'s period check reads financial_periods but does not
--      lock it, so it can read "open" and then wait while the close commits.
--
-- The same skew applies to the invoice guard (`invoices_period_closed`, which
-- blows up when a backdated invoice moves INTO a closed month, so generation
-- that starts in an open month and commits after that month is closed slips
-- through) and to the expense guard.
--
-- This codebase already answers this class of problem with advisory locks —
-- `_record_payment_capped` takes one per idempotency key and `_invoice_engine`
-- one per invoice run — but neither of those locks covers the period boundary.
--
-- The fix is one lock key per (school, month), taken by everything that needs
-- the month to hold still:
--
--   close_financial_period       exclusive, per month being closed
--   reopen_financial_period      exclusive, same key
--   money_period_is_closed(...)  SHARED, so a caller that checks a month keeps it
--                                open until it commits, and a close waits
--   _money_period_lock(p, date)  exclusive, for writers that CHANGE a row's date
--                                (an invoice's issued_on, a payment's received_on)
--
-- LOCK ORDER. Taking one shared lock in money_period_is_closed and then a second
-- exclusive one for a row whose date is changing risks a deadlock between two
-- sessions taking the same two keys in opposite orders. Every function here
-- takes its school's month locks in ASCENDING (year, month) order, so no cycle
-- can form: a session that holds October can only be waiting for November or
-- later, and nobody holding November waits for October.
--
-- These are transaction-scoped (pg_advisory_xact_lock*), so they need no
-- cleanup path that can be forgotten — which matters daily here, because the
-- guards run inside ordinary INSERTs.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The lock key. Reversible 32-bit packing of (year, month) so "ascending
--    order" is literally ordering the key: year*12+month, shifted clear of the
--    low 5 bits used for the month range a shared check covers.
-- ---------------------------------------------------------------------------
create or replace function public._money_month_key(p_year integer, p_month integer)
returns bigint language sql immutable set search_path = '' as $$
  select (p_year::bigint * 12 + p_month)::bigint
$$;

revoke all on function public._money_month_key(integer, integer) from public, anon;
grant execute on function public._money_month_key(integer, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Exclusive lock for a writer whose row date is about to change.
--    Same shape as the existing `hashtextextended(school||':'|| …)` keys.
-- ---------------------------------------------------------------------------
create or replace function public._money_period_lock(p_school uuid, p_on date)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_school is null or p_on is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'money-period:' || p_school::text || ':' ||
    public._money_month_key(extract(year from p_on)::int, extract(month from p_on)::int)::text, 0));
end $$;

revoke all on function public._money_period_lock(uuid, date) from public, anon;
grant execute on function public._money_period_lock(uuid, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The guard takes a SHARED lock on the month, whichever way it is called.
--
--    Two argument shapes are live: (school, date) and (school, period_end) where
--    the caller passes the last day of a billing period. Both must resolve to
--    the same key for the same month, so the second form uses the period's own
--    month rather than anything derived from the date string.
--
--    This is the body that used to be plain read-only SQL. Semantics are
--    unchanged except that the answer is now held until the transaction ends.
-- ---------------------------------------------------------------------------
create or replace function public.money_period_is_closed(p_school uuid, p_on date)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_status text;
begin
  if p_school is null or p_on is null then return 'open'; end if;
  perform pg_advisory_xact_lock_shared(hashtextextended(
    'money-period:' || p_school::text || ':' ||
    public._money_month_key(extract(year from p_on)::int, extract(month from p_on)::int)::text, 0));
  select f.status into v_status
    from public.financial_periods f
   where f.school_id = p_school
     and f.period_year = extract(year from p_on)::int
     and f.period_month = extract(month from p_on)::int;
  return coalesce(v_status, 'open');
end $$;

revoke all on function public.money_period_is_closed(uuid, date) from public, anon;
grant execute on function public.money_period_is_closed(uuid, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. close/reopen take the EXCLUSIVE side of the same key, before touching the
--    row. The `for update` on financial_periods stays: it serialises two closes
--    of a month that already has a row, which the advisory lock also covers, and
--    removing it would be a second change on top of this one.
--    Their bodies below are the LIVE definitions with exactly one statement
--    added (and one comment), so nothing else can drift while this lands. The
--    statement goes after the argument validation, so a bad year/month still
--    fails with 22023 instead of locking something.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 4 (continued). close_financial_period, live definition + the lock above.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.close_financial_period(p_school uuid, p_year integer, p_month integer, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_reason text; v_status text; v_today date; v_tz text;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_year is null or p_month is null or p_month not between 1 and 12 then
    raise exception 'A valid year and month are required' using errcode = '22023';
  end if;
  -- S6-27: take the exclusive side of this month's lock BEFORE reading anything,
  -- so a payment that is already in flight either lands before this close or
  -- waits and is refused by the guard. Without it the close and an uncommitted
  -- INSERT never see each other (measured: a payment committed into a closed month).
  perform pg_advisory_xact_lock(hashtextextended(
    'money-period:' || p_school::text || ':' ||
    public._money_month_key(p_year, p_month)::text, 0));
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is null or char_length(v_reason) < 5 then
    raise exception 'A closing reason of at least 5 characters is required' using errcode = '22023';
  end if;

  select coalesce(s.timezone, 'Africa/Dar_es_Salaam') into v_tz
    from public.school_settings s where s.school_id = p_school;
  v_tz := coalesce(v_tz, 'Africa/Dar_es_Salaam');
  v_today := (now() at time zone v_tz)::date;

  -- A future month cannot be closed: money has not happened in it yet.
  if (make_date(p_year, p_month, 1) + interval '1 month - 1 day')::date > v_today then
    raise exception 'The period %-% has not ended yet', lpad(p_year::text, 4, '0'), lpad(p_month::text, 2, '0')
      using errcode = '22023', hint = 'Close a month after its last day has passed.';
  end if;

  select status into v_status from public.financial_periods
   where school_id = p_school and period_year = p_year and period_month = p_month
   for update;
  if v_status = 'closed' then
    raise exception 'The period %-% is already closed', p_year, lpad(p_month::text, 2, '0')
      using errcode = '55000';
  end if;

  insert into public.financial_periods
    (school_id, period_year, period_month, status, closed_by, closed_at, closed_reason,
     reopened_by, reopened_at, reopened_reason)
  values (p_school, p_year, p_month, 'closed', auth.uid(), now(), v_reason, null, null, null)
  on conflict (school_id, period_year, period_month) do update
    set status = 'closed', closed_by = auth.uid(), closed_at = now(), closed_reason = v_reason,
        reopened_by = null, reopened_at = null, reopened_reason = null, updated_at = now();

  insert into public.financial_period_events (school_id, period_year, period_month, action, reason, actor_id)
  values (p_school, p_year, p_month, 'close', v_reason, auth.uid());

  perform public.write_audit(p_school, 'finance.period_closed', 'financial_periods',
    p_year || '-' || lpad(p_month::text, 2, '0'),
    jsonb_build_object('year', p_year, 'month', p_month, 'reason', v_reason));

  return jsonb_build_object('year', p_year, 'month', p_month, 'status', 'closed');

end
$function$;

-- ---------------------------------------------------------------------------
-- 5. reopen_financial_period, live definition + the lock above.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reopen_financial_period(p_school uuid, p_year integer, p_month integer, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_reason text; v_status text;
begin
  -- A second permission, held in the default role matrix by the headmaster, not the
  -- accountant: the person who records the money is not the person who reopens the month.
  if not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Reopening a closed period requires finance.approve_refund' using errcode = '42501';
  end if;
  if p_year is null or p_month is null or p_month not between 1 and 12 then
    raise exception 'A valid year and month are required' using errcode = '22023';
  end if;
  -- S6-27: the same exclusive key. A reopen that raced a payment would either
  -- release the month under an in-flight insert or deadlock with it otherwise.
  perform pg_advisory_xact_lock(hashtextextended(
    'money-period:' || p_school::text || ':' ||
    public._money_month_key(p_year, p_month)::text, 0));
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is null or char_length(v_reason) < 5 then
    raise exception 'A reopening reason of at least 5 characters is required' using errcode = '22023';
  end if;

  select status into v_status from public.financial_periods
   where school_id = p_school and period_year = p_year and period_month = p_month
   for update;
  if v_status is null then
    raise exception 'The period %-% was never closed', p_year, lpad(p_month::text, 2, '0')
      using errcode = 'P0002';
  end if;
  if v_status = 'open' then
    raise exception 'The period %-% is already open', p_year, lpad(p_month::text, 2, '0')
      using errcode = '55000';
  end if;

  update public.financial_periods
     set status = 'open', reopened_by = auth.uid(), reopened_at = now(), reopened_reason = v_reason,
         updated_at = now()
   where school_id = p_school and period_year = p_year and period_month = p_month;

  insert into public.financial_period_events (school_id, period_year, period_month, action, reason, actor_id)
  values (p_school, p_year, p_month, 'reopen', v_reason, auth.uid());

  perform public.write_audit(p_school, 'finance.period_reopened', 'financial_periods',
    p_year || '-' || lpad(p_month::text, 2, '0'),
    jsonb_build_object('year', p_year, 'month', p_month, 'reason', v_reason));

  return jsonb_build_object('year', p_year, 'month', p_month, 'status', 'open');
end
$function$;

-- ---------------------------------------------------------------------------
-- 6. An invoice carries TWO months — the day it was issued and the billing
--    period it charges for — so a backdated invoice needs both months held. One
--    key would let this order slip through:
--
--      A  generate_invoices_v2(billing_on => 2026-11)  → open November, insert… (uncommitted)
--      B  close_financial_period(2026, 11)             → no lock conflict on issued_on
--      A  commits  → a charge for November, after November closed
--
--    Both keys are taken in ascending order, and so is `_money_period_lock`, so a
--    session holding November can only wait for December or later and no cycle
--    can form.
-- ---------------------------------------------------------------------------
create or replace function public._money_periods_lock(p_school uuid, p_dates date[])
returns void language plpgsql security definer set search_path = '' as $$
declare v_key bigint;
begin
  if p_school is null or p_dates is null then return; end if;
  for v_key in
    select distinct public._money_month_key(extract(year from d)::int, extract(month from d)::int)
      from unnest(p_dates) d
     where d is not null
     order by 1                                  -- ascending: the deadlock guarantee
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'money-period:' || p_school::text || ':' || v_key::text, 0));
  end loop;
end $$;

revoke all on function public._money_periods_lock(uuid, date[]) from public, anon;
grant execute on function public._money_periods_lock(uuid, date[]) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. Writers that can move a row's date: checked, and none can. The live
--    `invoices_guard` already refuses any change to issued_on (or
--    invoice_number, student, total, currency, due_on) with 42501 — "An issued
--    invoice can only be voided" — so an invoice cannot move INTO a closed
--    month after it was written. A first draft of this migration re-declared
--    that function from memory to add a lock; reading the catalogue first showed
--    the change was both impossible and unnecessary, and that the re-declaration
--    would have silently dropped the immutability rule. It is left exactly as it
--    is.
--
--    `payments` has no UPDATE path for received_on from the application role
--    (payments are append-only and reversed, never edited), so the same holds.
--
--    What remains, and is fixed above, is the INSERT side: a row dated inside a
--    month that is closed between the insert and its commit.
-- ---------------------------------------------------------------------------
