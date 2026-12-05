-- S2-058: the lower date bound on money was derived from a table any academic manager could
-- widen. The guard's own boundary was user-writable.
--
-- S2-054 refuses money dated before "the school's accounting begins", computed as
-- `min(academic_years.starts_on)`. `academic_years` is writable by the app role with plain
-- INSERT/UPDATE/DELETE under `academics.manage` -- a permission the **academic_officer** role
-- holds with no finance rights at all. Measured on a fresh migrated database:
--
--   1. record_payment(received_on => '2019-01-01')            -> refused (22023)
--   2. update academic_years set starts_on = '2019-01-01'     -> ACCEPTED
--      audit row: action='update', metadata={changed_columns:[starts_on]}
--   3. the SAME 2019 payment                                  -> ACCEPTED
--      (backdate_reason = 'old fees from the ledger', so it is disclosed, but disclosed as
--       a legitimate late entry rather than as a widened boundary)
--   4. insert a brand-new 2018 academic year                  -> ACCEPTED, floor now 2018-01-01
--
-- So the S2-055 disclosure still captured the reason, but the *boundary* it was measured
-- against was moved by someone who cannot record money. Two permissions leaked into each
-- other.
--
-- Fix: the accounting start is append-only through the app role. An academic year may be
-- created (a school onboarded in 2026 may legitimately load its 2025 history) and it may
-- SHRINK (moving starts_on later, or deleting a year, only tightens the bound). What it may
-- not do is WIDEN backwards: moving starts_on earlier, or creating a year that starts before
-- the current floor, requires a platform administrator. That is the one operation that
-- loosens a financial control.
--
-- Why not simply require a permission: the hole is that `academics.manage` is the wrong
-- permission for a finance control. A school-wide "can widen its own accounting start" right
-- is not something the role matrix should grant silently, so it is reserved to the platform.
--
-- Why not guard DELETE: deleting a year cascades into terms, enrollments, fee structures and
-- exams (see the FK list); a blanket refusal would remove a legitimate cleanup path and the
-- operation can only tighten the bound. It stays free and audited, and S2-059 records the
-- cascade as its own finding.

create or replace function public.academic_year_accounting_floor()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $function$
declare
  v_floor date;
  v_exempt boolean;
begin
  -- Only the application role is bounded; migrations and fixtures run as the owner.
  if not pg_has_role(current_user, 'authenticated', 'MEMBER') then
    return coalesce(new, old);
  end if;
  v_exempt := public.is_platform_admin();

  if tg_op = 'UPDATE' and new.starts_on <> old.starts_on and new.starts_on < old.starts_on then
    if not v_exempt then
      raise exception
        'The accounting start cannot be moved earlier (% to %). It is the earliest date money may be recorded for.',
        old.starts_on, new.starts_on
        using errcode = '42501',
              hint = 'Moving a start date later (or deleting a year) is allowed. Moving it earlier needs a platform administrator.';
    end if;
  end if;

  if tg_op = 'INSERT' and not v_exempt then
    select min(y.starts_on) into v_floor
      from public.academic_years y where y.school_id = new.school_id;
    if v_floor is not null and new.starts_on < v_floor then
      raise exception
        'A new academic year cannot start before the school''s accounting start (%).',
        v_floor
        using errcode = '42501',
              hint = 'Loading older history needs a platform administrator: it widens the window in which money can be dated.';
    end if;
  end if;

  return coalesce(new, old);
end
$function$;

revoke all on function public.academic_year_accounting_floor() from public;

drop trigger if exists academic_years_accounting_floor on public.academic_years;
create trigger academic_years_accounting_floor
  before insert or update of starts_on on public.academic_years
  for each row execute function public.academic_year_accounting_floor();

-- The lower bound is now derived in one place, so the money guard and any future reader
-- cannot disagree about where accounting starts.
create or replace function public.school_accounting_start(p_school uuid)
returns date
language sql
stable
security invoker
set search_path to ''
as $function$
  select min(y.starts_on) from public.academic_years y where y.school_id = p_school
$function$;

revoke all on function public.school_accounting_start(uuid) from public, anon;
grant execute on function public.school_accounting_start(uuid) to authenticated;

-- ------------------------------------------------------- the support path ----
-- The guard above exempts a platform administrator, but a platform administrator is not a
-- member of the school and holds no `academics.manage` there, so the RLS policy on
-- academic_years filters the row away and an UPDATE silently affects ZERO rows (measured:
-- rowCount=0, no error). Leaving it there would have made the accounting start a one-way
-- door and quietly broken the legitimate case: a school onboarded in December that needs to
-- load the fees it collected since January.
--
-- So the exemption gets a real door: one definer function, platform-admin only, reason
-- required, audited. It can only WIDEN (move the earliest start earlier); narrowing is the
-- free direction and stays with the school.
create or replace function public.platform_set_accounting_start(
  p_school uuid, p_starts_on date, p_reason text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_reason text; v_floor date; v_year uuid;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is null or char_length(v_reason) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  if p_starts_on is null then
    raise exception 'A start date is required' using errcode = '22023';
  end if;
  if p_starts_on > (now() at time zone 'Africa/Dar_es_Salaam')::date then
    raise exception 'The accounting start cannot be in the future' using errcode = '22023';
  end if;

  select min(y.starts_on), (array_agg(y.id order by y.starts_on))[1] into v_floor, v_year
    from public.academic_years y where y.school_id = p_school;
  if v_year is null then
    raise exception 'This school has no academic year to anchor' using errcode = 'P0002';
  end if;
  if p_starts_on >= v_floor then
    raise exception
      'The accounting start is already %; this function only widens it.', v_floor
      using errcode = '22023',
            hint = 'Narrowing the window is a normal edit the school can make itself.';
  end if;

  -- The trigger sees current_user = owner here; the guard reads the same predicate, and
  -- is_platform_admin() is the exemption, so this passes by design and not by accident.
  update public.academic_years set starts_on = p_starts_on, updated_at = now() where id = v_year;

  perform public.write_audit(p_school, 'finance.accounting_start_widened', 'academic_years', v_year::text,
    jsonb_build_object('from', v_floor, 'to', p_starts_on, 'reason', v_reason));

  return jsonb_build_object('school_id', p_school, 'from', v_floor, 'to', p_starts_on);
end
$function$;

revoke all on function public.platform_set_accounting_start(uuid, date, text) from public, anon;
grant execute on function public.platform_set_accounting_start(uuid, date, text) to authenticated;
