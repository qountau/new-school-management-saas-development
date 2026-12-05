-- S2-055 (expenses): the same backdating contract as payments, but expenses are inserted
-- directly by the app role, so the reason cannot be carried on a function argument.
--
-- `authenticated` holds INSERT on public.expenses (checked by the S2-054 suite), and the
-- insert policy only pins `recorded_by = auth.uid()`. Nothing required a reason, so an
-- expense could be dated into a month that was already reported with no trace -- the
-- mirror of the payment case, and the direction that lets a school understate a surplus.
--
-- Carrying the reason: a table trigger fires AFTER the row is built, so it cannot ask for
-- a missing value. Instead the reason travels in a transaction-local setting, the same
-- mechanism `record_payment` uses for payments, and the app's action sets it before the
-- insert. A caller that skips it is refused, which is the point.
--
-- Rollback: drop the column and the trigger; the insert policy is untouched.

alter table public.expenses add column if not exists backdate_reason text;
alter table public.expenses drop constraint if exists expenses_backdate_reason_check;
alter table public.expenses add constraint expenses_backdate_reason_check
  check (backdate_reason is null or char_length(btrim(backdate_reason)) between 5 and 300);

comment on column public.expenses.backdate_reason is
  'S2-055: why this expense is dated before the day it was entered. NULL means it was booked on its own date.';

create or replace function public.expense_backdate_guard()
returns trigger
language plpgsql
-- invoker, for the same reason as money_date_not_after_today: the role test below must see
-- the writing role, not the owner's.
security invoker
set search_path to ''
as $function$
declare
  v_tz text;
  v_today date;
  v_days int;
  v_reason text;
begin
  if not pg_has_role(current_user, 'authenticated', 'MEMBER') then
    return new;
  end if;

  select coalesce(s.timezone, 'Africa/Dar_es_Salaam') into v_tz
    from public.school_settings s where s.school_id = new.school_id;
  v_tz := coalesce(v_tz, 'Africa/Dar_es_Salaam');
  v_today := (now() at time zone v_tz)::date;
  v_days := v_today - new.incurred_on;

  v_reason := nullif(btrim(coalesce(current_setting('app.money_backdate_reason', true), '')), '');
  if v_days > 0 and v_reason is null then
    raise exception
      'An expense dated % (% day(s) before today) needs a reason for the late entry.',
      new.incurred_on, v_days
      using errcode = '22023',
            hint = 'Enter why the expense is being recorded late, e.g. "receipt arrived from the supplier".';
  end if;
  new.backdate_reason := case when v_days > 0 then v_reason else null end;
  return new;
end
$function$;

revoke all on function public.expense_backdate_guard() from public;

drop trigger if exists expenses_backdate_guard on public.expenses;
create trigger expenses_backdate_guard
  before insert on public.expenses
  for each row execute function public.expense_backdate_guard();

-- An updated date is a period move too. `authenticated` cannot UPDATE expenses at all
-- (verified), so this is a backstop for a future grant rather than a live path.
drop trigger if exists expenses_backdate_guard_update on public.expenses;
create trigger expenses_backdate_guard_update
  before update of incurred_on on public.expenses
  for each row execute function public.expense_backdate_guard();
