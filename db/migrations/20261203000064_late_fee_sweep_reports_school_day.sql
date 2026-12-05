-- S2-041 — the late-fee sweep applies penalties on the SCHOOL's day but reports a
-- hardcoded Dar es Salaam day.
--
-- THE DEFECT
-- ----------
-- 20261203000058 (S2-026) did the important half correctly: `v_on` is computed per
-- school from that school's own timezone,
--     v_on := coalesce(p_on, (now() at time zone v_tz)::date);
-- and `v_on` is what is passed to _apply_late_fees(). That is the part that decides
-- whether a penalty applies and how many days it covers.
--
-- But the value the function REPORTS has a different provenance:
--     'on', coalesce(p_on, (now() at time zone 'Africa/Dar_es_Salaam')::date)
-- The timezone is hardcoded, so the reported date is the Dar es Salaam date
-- regardless of which school was processed or what its configured timezone is.
--
-- CONSEQUENCE
-- -----------
-- The two disagree for every school that is not on UTC+3, and they disagree
-- precisely during the hours when the local dates have rolled over differently.
-- Measured on a UTC+14 school while Dar was still on the previous date:
--     school_today      : 2026-12-06
--     returned as "on"  : 2026-12-05
-- The cron route src/app/api/cron/late-fees/route.ts returns this object verbatim to
-- its caller, so the run's audit record can state that penalties were applied "on"
-- a day on which, for that school, they were not. That is the reconciliation signal
-- an operator uses to decide whether a day was already swept.
--
-- The previous migration's own comment described the intended behaviour as "the 'on'
-- field is now the per-school date of the LAST school processed". The code never did
-- that: the hardcoded literal predates the change and the summary line was not
-- updated with it. So this is not a design disagreement, it is an unfinished edit.
--
-- THE FIX
-- -------
-- Remember the last school's date and report that, which is what the header always
-- claimed. Two deliberate details:
--   * `v_last_on` is assigned BEFORE _apply_late_fees is called, so a school whose
--     penalty application raises (contained by S2-022) still contributes its date.
--     Reporting the last SUCCESSFUL school would make the field skip a day whenever
--     the final school failed, which is exactly when an operator is most likely to
--     be reading it.
--   * When no school has an active rule the function reports the platform default
--     day, preserving the previous behaviour for the empty sweep rather than
--     returning null. `schools: 0` already distinguishes that case.
--
-- PRESERVED CONTRACTS (do not weaken)
-- -----------------------------------
--   S2-022  the per-school `begin ... exception when others` block is unchanged, and
--           the failed count and warning are unchanged;
--   S2-026  the loop still derives the date from school_settings.timezone inside the
--           loop, still honours an explicit p_on exactly, and still falls back to
--           Africa/Dar_es_Salaam for a school with no settings row. The regression
--           test asserts on the function body, so all three patterns are preserved
--           verbatim;
--   the signature (date) is unchanged, so the existing grants still apply -- but they
--           are re-asserted below because CREATE OR REPLACE can silently drop
--           privileges if the function were ever dropped and recreated instead.
--
-- Rollback: CREATE OR REPLACE back to the 20261203000058 definition (restores the
-- hardcoded summary line). No table, row, grant or index is touched; this migration
-- only replaces a function body.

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
  v_last_on date;          -- S2-041: the reporting date of the last school visited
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

    -- S2-041: record the date this school is being swept for BEFORE applying, so a
    -- school whose application fails still reports the day it was attempted for.
    v_last_on := v_on;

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

  -- S2-041: report the per-school day, not a platform-wide constant. An explicit
  -- p_on is still echoed back exactly, and an empty sweep keeps its previous result.
  return jsonb_build_object('schools', v_schools, 'penalties_applied', v_total,
                            'failed', v_failed,
                            'on', coalesce(p_on, v_last_on,
                                           (now() at time zone 'Africa/Dar_es_Salaam')::date));
end $function$;

-- Re-assert the surface. The signature is unchanged; this is a guard against the
-- grants being lost rather than a change of policy.
revoke all on function public.run_late_fees_all(date) from public, anon;
grant execute on function public.run_late_fees_all(date) to authenticated;
