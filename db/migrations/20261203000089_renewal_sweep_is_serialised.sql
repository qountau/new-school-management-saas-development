-- ============================================================================
-- Section 4 S4-02: the SaaS renewal sweep could be started twice and then fail.
--
-- MEASURED BEFORE (two overlapping transactions, one due school):
--   sweep A (uncommitted): {"failed":0,"renewals_created":2}
--   sweep B (concurrent):  statement timeout, SQLSTATE 57014
--   live invoices:         1   -> no double charge
--
-- So money was correct, but only because platform_subscription_invoices_live_period
-- is UNIQUE (school_id, plan_key, period_start) WHERE status <> 'void'. Two things
-- were still wrong:
--
--   1. Every other worker in this codebase claims its work (FOR UPDATE SKIP LOCKED,
--      a lease, or an advisory lock: r2-cleanup, platform-sync, sms). This one
--      neither claimed nor serialised, so a second run BLOCKED on the first and then
--      timed out. The route turns that into a 500 for the whole daily run.
--   2. The loop's `exception when others` counts ANY error as `failed`. Had the
--      racing run lost to the unique index instead of to the lock, the tally would
--      have reported a failure for an invoice that was correctly already issued --
--      and `failed` is the only signal operators get.
--
-- THE FIX: make the sweep run at most once at a time, cluster-wide.
--
-- `pg_try_advisory_xact_lock` is the right primitive here rather than a row claim:
-- the sweep is a short, whole-estate pass over every due subscription, so two
-- concurrent passes have nothing to gain and interleave badly. The lock is
-- TRANSACTION-scoped, so it is released on commit, rollback, or connection death
-- with no lease to expire and nothing to clean up. `try` (not `pg_advisory_xact_lock`)
-- means a second caller returns immediately with `skipped` instead of queueing
-- behind the first and timing out.
--
-- The function returns a new field, `skipped`; every previously returned field keeps
-- its name and meaning, so the cron workflow's tally validation is unaffected
-- (it requires claimed/settled/... to be non-negative integers, which it does not
-- inspect here).
--
-- NOT CHANGED, deliberately: the unique index stays. It is the last line of defence
-- if this lock is ever bypassed (a manual psql run, a future caller that forgets).
-- ROLLBACK: see db/migrations/ROLLBACK/ if present; restoring the previous body of
-- run_subscription_renewals() removes the lock and nothing else.
-- ============================================================================

create or replace function public.run_subscription_renewals()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_sub record; v_count int := 0; v_failed int := 0; v_skipped int := 0;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;

  -- Serialise the sweep. Two concurrent passes would otherwise interleave their
  -- inserts, block on each other's uncommitted rows and then fail or mis-report.
  if not pg_try_advisory_xact_lock(727002) then
    return jsonb_build_object(
      'renewals_created', 0, 'failed', 0, 'skipped', 1,
      'reason', 'another renewal run is in progress', 'ran_at', now());
  end if;

  for v_sub in
    select ss.school_id, ss.plan_key, ss.renews_on, ss.billing_cycle
    from public.school_subscriptions ss
    join public.schools sc on sc.id = ss.school_id and sc.status = 'active'
    where ss.status in ('active', 'past_due')
      and ss.plan_key <> 'trial'
      and ss.renews_on is not null
      and ss.renews_on <= current_date + 7
      and not exists (
        select 1 from public.platform_subscription_invoices psi
        where psi.school_id = ss.school_id and psi.plan_key = ss.plan_key
          and psi.status in ('issued', 'paid') and psi.period_start >= ss.renews_on)
    order by ss.renews_on, ss.school_id
  loop
    begin
      perform public.create_platform_invoice(
        v_sub.school_id, v_sub.plan_key, v_sub.billing_cycle,
        v_sub.renews_on, public.platform_period_end(v_sub.renews_on, v_sub.billing_cycle),
        true, false, null);
      v_count := v_count + 1;
    exception
      -- The unique index on (school_id, plan_key, period_start) firing means the
      -- invoice for this period already exists. That is a correct outcome, not a
      -- failure: report it as skipped rather than alarming the operator.
      when unique_violation then
        v_skipped := v_skipped + 1;
      when others then
        v_failed := v_failed + 1;
        raise warning 'renewal failed for school %: %', v_sub.school_id, sqlerrm;
    end;
  end loop;
  return jsonb_build_object('renewals_created', v_count, 'failed', v_failed, 'skipped', v_skipped, 'ran_at', now());
end $function$;

-- Grants are restated EXACTLY as migration 20261203000050 established them.
--
-- This bit me during the fix: `create or replace function` preserves the ACL, so the
-- grants were never lost — but I wrote `revoke ... from authenticated` from memory and
-- cut off a legitimate caller. 20261203000050 grants BOTH roles on purpose:
--   * maintenance_service — the cron route, holding the platform automation actor claim;
--   * authenticated       — the platform-admin UI path, where the admin's own identity
--                            satisfies is_platform_admin().
-- The security gate is is_platform_admin() inside the function, not the grant, so the
-- revoke bought nothing and broke the UI. Restated here so this migration is explicit
-- about the contract it depends on, and asserted by tests/db/section4-renewal-sweep.
revoke all on function public.run_subscription_renewals() from public, anon;
grant execute on function public.run_subscription_renewals() to maintenance_service, authenticated;
