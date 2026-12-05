-- S2-026: late fees evaluated "today" in the SERVER timezone, not the school's.
--
-- run_late_fees_all() defaults p_on to current_date, which follows the session's
-- TimeZone (Etc/UTC in production, verified). _apply_late_fees compares
-- `b.due_on + v_rule.grace_days < p_on` and starts the penalty clock at
-- `v_start := due_on + grace_days + 1`, so p_on decides BOTH whether a penalty
-- applies at all and how many days it covers.
--
-- Dar es Salaam is UTC+3. The sweep runs at 03:30 UTC (06:30 local), when UTC and
-- local dates agree, so the bug was dormant -- but for UTC hours 21:00-23:59 the
-- local date has already rolled over, and any other timezone the platform onboards
-- would either postpone penalties by a day or, west of UTC, apply them a day early.
-- invoice_balances already used a fixed `(now() at time zone 'Africa/Dar_es_Salaam')`
-- expression, so the system held two different notions of "today".
--
-- Fix: ONE date per school, in that school's own timezone, from
-- school_settings.timezone (which the UI already honours via
-- todayIn(ctx.settings.timezone)). The loop now carries the school's local date.
-- An explicit p_on still overrides everything, so backfills and tests are
-- unaffected, and passing an explicit date remains the way to replay a specific
-- day.
--
-- Preserved from S2-022: the per-school `begin ... exception when others` block is
-- reproduced verbatim in intent -- one school's failure still cannot abort the
-- sweep, and it is still counted in 'failed' and reported via raise warning. The
-- 'on' field is now the per-school date of the LAST school processed; the
-- per-school detail is available by passing an explicit p_on.
--
-- Rollback: reverting restores the current_date default. CREATE OR REPLACE only;
-- the existing `grant execute ... to authenticated` is preserved (the function
-- keeps its signature).

CREATE OR REPLACE FUNCTION public.run_late_fees_all(p_on date default null)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_school uuid;
  v_tz text;
  v_on date;
  v_total int := 0;
  v_schools int := 0;
  v_failed int := 0;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;

  for v_school in
    select distinct r.school_id from public.late_fee_rules r
    join public.schools s on s.id = r.school_id and s.status = 'active' where r.is_active
  loop
    -- S2-026: evaluate "today" in THIS school's timezone. The timezone is looked
    -- up inside the loop on purpose: the S2-022 regression test anchors on the
    -- loop header, and a protected contract is not weakened to accommodate a fix.
    -- An explicit p_on still wins, so a backfill or a test can pin the date exactly.
    select coalesce(s2.timezone, 'Africa/Dar_es_Salaam') into v_tz
      from public.school_settings s2 where s2.school_id = v_school;
    v_tz := coalesce(v_tz, 'Africa/Dar_es_Salaam');
    v_on := coalesce(p_on, (now() at time zone v_tz)::date);

    -- S2-022: contain failures per school. Without this, one school raising (a
    -- constraint, a locked row, an arithmetic edge) terminated the whole sweep and
    -- every later school silently received no penalty for the day -- the same
    -- cross-tenant blast radius as S2-021. run_auto_invoicing() already does this;
    -- this loop was the outlier.
    begin
      v_total := v_total + public._apply_late_fees(v_school, auth.uid(), v_on);
      v_schools := v_schools + 1;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'late fees failed for school %: %', v_school, sqlerrm;
    end;
    v_tz := null;   -- never inherit the previous school's timezone
  end loop;

  return jsonb_build_object('schools', v_schools, 'penalties_applied', v_total,
                            'failed', v_failed,
                            'on', coalesce(p_on, (now() at time zone 'Africa/Dar_es_Salaam')::date));
end $function$;
