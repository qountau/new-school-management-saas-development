-- S2-056: Financial Periods — a closed month refuses new money, and closing one is a
-- decision by a different person than the one who records the money.
--
-- The user asked for a "Financial Periods table that tracks closed months" as the smaller
-- alternative to a full lock. This is that, built the minimum way that is still honest:
--
--   * a school can CLOSE a month; while closed, no new money may be dated into it;
--   * a closed month can be REOPENED, but only by someone holding
--     `finance.approve_refund` -- in the default role matrix that is the headmaster, while
--     the accountant is the one who records payments and expenses. Closing is a decision,
--     reopening is a second decision by a different desk. That separation is the control;
--   * both actions are audited with a mandatory reason;
--   * nothing is reversible in place: the row keeps who closed it, when, and why.
--
-- Deliberate limits, stated so they are not mistaken for completeness:
--   * This does NOT freeze already-recorded rows. Reversing or refunding a payment from a
--     closed month is still possible, because a refund is a correction of real money, not a
--     new period entry; the reversal is audited in its own right.
--   * This is not an accounting close with carried balances. It is a per-month admission
--     gate plus a paper trail.
--
-- Self-approval is ALLOWED: the school_owner holds `*`, so refusing self-approval would make
-- the feature unusable for every single-owner school while adding nothing (an owner who wants
-- to backdate can already edit the database through the product). The audit records the actor
-- either way. Saying this plainly matters more than a gate that only looks strict.
--
-- Environments are global: `2026-04` is the same month everywhere, so a period row is per
-- school + year + month, and the check reads the school's own calendar. `academic_years` is
-- not consulted, which means this also works for schools whose years are not January-based.

create table if not exists public.financial_periods (
  school_id uuid not null references public.schools (id) on delete cascade,
  period_year integer not null check (period_year between 2000 and 2100),
  period_month integer not null check (period_month between 1 and 12),
  status text not null default 'closed' check (status in ('closed', 'open')),
  closed_by uuid references auth.users (id) on delete set null,
  closed_at timestamptz,
  closed_reason text check (closed_reason is null or char_length(btrim(closed_reason)) between 5 and 300),
  reopened_by uuid references auth.users (id) on delete set null,
  reopened_at timestamptz,
  reopened_reason text check (reopened_reason is null or char_length(btrim(reopened_reason)) between 5 and 300),
  updated_at timestamptz not null default now(),
  primary key (school_id, period_year, period_month),
  unique (school_id, period_year, period_month),
  -- A closed row must say who closed it and why; an open row must not pretend to be closed.
  check (
    (status = 'closed' and closed_by is not null and closed_at is not null and closed_reason is not null)
    or (status = 'open' and reopened_by is not null and reopened_at is not null and reopened_reason is not null)
  )
);

comment on table public.financial_periods is
  'S2-056: per-school month close. A closed month refuses new money; reopening needs finance.approve_refund and a reason.';

create index if not exists financial_periods_school_status_idx
  on public.financial_periods (school_id, status);

-- Append-only history: the current row answers "is it closed", the log answers "what happened".
create table if not exists public.financial_period_events (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  period_year integer not null,
  period_month integer not null,
  action text not null check (action in ('close', 'reopen')),
  reason text not null check (char_length(btrim(reason)) between 5 and 300),
  actor_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  foreign key (school_id, period_year, period_month)
    references public.financial_periods (school_id, period_year, period_month) on delete cascade
);

create index if not exists financial_period_events_school_idx
  on public.financial_period_events (school_id, period_year desc, period_month desc);

alter table public.financial_periods enable row level security;
alter table public.financial_period_events enable row level security;

-- Read: any member with finance.view. Write: only through the RPCs below, never directly,
-- so the permission split and the audit cannot be bypassed with a table update.
drop policy if exists financial_periods_read on public.financial_periods;
create policy financial_periods_read on public.financial_periods
  for select using (public.has_permission(school_id, 'finance.view'));

drop policy if exists financial_period_events_read on public.financial_period_events;
create policy financial_period_events_read on public.financial_period_events
  for select using (public.has_permission(school_id, 'finance.view'));

revoke all on public.financial_periods from public, anon, authenticated;
revoke all on public.financial_period_events from public, anon, authenticated;
grant select on public.financial_periods to authenticated;
grant select on public.financial_period_events to authenticated;

-- --------------------------------------------------------------- lifecycle ----

create or replace function public.close_financial_period(
  p_school uuid, p_year integer, p_month integer, p_reason text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_reason text; v_status text; v_today date; v_tz text;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_year is null or p_month is null or p_month not between 1 and 12 then
    raise exception 'A valid year and month are required' using errcode = '22023';
  end if;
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

create or replace function public.reopen_financial_period(
  p_school uuid, p_year integer, p_month integer, p_reason text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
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

revoke all on function public.close_financial_period(uuid, integer, integer, text) from public, anon;
revoke all on function public.reopen_financial_period(uuid, integer, integer, text) from public, anon;
grant execute on function public.close_financial_period(uuid, integer, integer, text) to authenticated;
grant execute on function public.reopen_financial_period(uuid, integer, integer, text) to authenticated;

-- ------------------------------------------------------------ the admission gate ----

-- SECURITY INVOKER: the role test must see the writing role, and the function only reads.
create or replace function public.money_period_is_closed(p_school uuid, p_on date)
returns text
language sql
stable
security invoker
set search_path to ''
as $function$
  select f.status
    from public.financial_periods f
   where f.school_id = p_school
     and f.period_year = extract(year from p_on)::int
     and f.period_month = extract(month from p_on)::int
     and f.status = 'closed'
$function$;

revoke all on function public.money_period_is_closed(uuid, date) from public, anon;
grant execute on function public.money_period_is_closed(uuid, date) to authenticated;
