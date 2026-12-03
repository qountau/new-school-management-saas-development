-- ============================================================================
-- Section 1 / cycle R4 — finding S1-017
--
-- check_school_subscription(p_school) is SECURITY DEFINER, executable by any
-- authenticated tenant member, and it WRITES:
--
--   update public.school_subscriptions
--      set status = 'past_due', changed_at = now()
--    where school_id = p_school and status = 'active' and renews_on < current_date - 7;
--
-- src/lib/context.ts:78 calls it on every page load, so the write is part of the
-- normal read path — but the function itself never checked a billing permission.
-- Proven before the fix, a permission-free 'parent' member:
--
--   before: school_subscriptions.status = 'active'
--   select public.check_school_subscription(<school>)   ->  "past_due"
--   after:  school_subscriptions.status = 'past_due'
--
-- school_access_state() then reports 'past_due', which src/lib/platform.ts:28
-- treats as a blocking access state. Any member could therefore freeze their own
-- school's billing standing (and the platform's dunning clock is advanced by a
-- tenant at a moment of that tenant's choosing).
--
-- Fix: the read path becomes read-only and tells the truth about the stored
-- status plus the lapsed-renewal condition. The transition belongs to the
-- platform's scheduled reconciliation, which already runs with a platform admin
-- identity (src/app/api/cron/platform-renewals/route.ts -> run_subscription_renewals).
-- ============================================================================

create or replace function public.check_school_subscription(p_school uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare v text; v_renews date;
begin
  if not (public.is_school_member(p_school) or public.is_platform_admin()) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  -- Read-only: never mutate billing state from a tenant-facing read path.
  select status, renews_on into v, v_renews
    from public.school_subscriptions where school_id = p_school;
  if v is null then return 'none'; end if;
  -- The UI must still see an overdue subscription as past due even before the
  -- nightly job persists the transition.
  if v = 'active' and v_renews is not null and v_renews < current_date - 7 then
    return 'past_due';
  end if;
  return v;
end $$;

-- Platform-only, auditable transition that persists the same rule.
create or replace function public.mark_lapsed_subscriptions_past_due(p_on date default current_date)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare v_n integer;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  update public.school_subscriptions
     set status = 'past_due', changed_at = now()
   where status = 'active'
     and renews_on is not null
     and renews_on < p_on - 7;
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.mark_lapsed_subscriptions_past_due(date) from public, anon, authenticated;
grant execute on function public.mark_lapsed_subscriptions_past_due(date) to maintenance_service;
