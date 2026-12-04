-- S2-022: one school's late-fee failure aborted the sweep for every school.
--
-- run_late_fees_all() loops over every active school with an active late-fee rule
-- and called _apply_late_fees() with no exception handler. Any error raised for
-- ONE school therefore terminated the whole call, so every school ordered after it
-- silently received no penalty for the day -- the same cross-tenant blast radius
-- as S2-021, on the money path. run_auto_invoicing() already wraps its per-school
-- call in `begin ... exception when others`, so this loop was the outlier rather
-- than a deliberate design.
--
-- The fix mirrors that existing precedent: contain the error, report the count in
-- a new 'failed' field, and keep sweeping. Note the containment does NOT weaken any
-- guard -- _apply_late_fees still raises, and the raise is still recorded; it just
-- no longer destroys unrelated schools' work.
--
-- Honest limitation: this containment cannot be proven by forcing a failure,
-- because every write path it touches is fully constrained (late_fee_rules checks,
-- financial_adjustments checks) and finance_immutable() refuses all mutation of
-- financial_adjustments, so there is no legitimate way to make one school raise on
-- demand. Evidence is therefore structural (handler present, matched against
-- run_auto_invoicing) plus the verified happy path (2 schools, 2 penalties, failed=0).
--
-- Rollback: reverting removes the isolation and the 'failed' field. CREATE OR
-- REPLACE only; existing grants (authenticated) are preserved.
CREATE OR REPLACE FUNCTION public.run_late_fees_all(p_on date default current_date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_school uuid; v_total int := 0; v_schools int := 0; v_failed int := 0;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  for v_school in
    select distinct r.school_id from public.late_fee_rules r
    join public.schools s on s.id = r.school_id and s.status = 'active' where r.is_active
  loop
    -- S2-022: contain failures per school. Without this, one school raising (a
    -- constraint, a locked row, an arithmetic edge) terminated the whole sweep and
    -- every later school silently received no penalty for the day -- the same
    -- cross-tenant blast radius as S2-021. run_auto_invoicing() already does this;
    -- this loop was the outlier.
    begin
      v_total := v_total + public._apply_late_fees(v_school, auth.uid(), p_on);
      v_schools := v_schools + 1;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'late fees failed for school %: %', v_school, sqlerrm;
    end;
  end loop;
  return jsonb_build_object('schools', v_schools, 'penalties_applied', v_total,
                            'failed', v_failed, 'on', p_on);
end $function$;
