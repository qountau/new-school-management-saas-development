-- ============================================================================
-- S2-014 (Medium): a cancelled school silently regained FULL trial capacity.
--
-- _plan_internal() resolves capacity with:
--
--     coalesce((select plan_key from school_subscriptions
--                where school_id = p AND status = 'active'), 'trial')
--
-- The fallback was meant for a school that has no subscription row yet (brand-new
-- onboarding). It also fires when a subscription EXISTS but is not active
-- ('cancelled', 'expired', 'past_due'), so the school is silently re-granted the
-- TRIAL plan. Migration 77 hardened the case where no plan resolved at all; it did
-- not cover this one.
--
-- Measured before this migration (seed plans: a 20-student plan and trial at 150):
--     subscription: active, plan=qcaaabaaa, max_students=20
--     update school_subscriptions set status='cancelled'
--     _plan_internal() -> plan=trial, max_students=150
--
-- So a school that stopped paying for 20 students could admit 150 — 7.5x the
-- capacity it had paid for — and the SMS allowance grew the same way, because
-- assert_student_limit/assert_staff_limit/assert_sms_limit and _adjust_capacity
-- all resolve through this one function.
--
-- The read side already told the truth: school_access_state() reports 'cancelled'
-- or 'expired'. Only the entitlement path disagreed with it.
--
-- Fix: keep the trial fallback ONLY when the school has no subscription row at
-- all (genuine onboarding). A school that HAS a row but is not active resolves to
-- no plan, which every caller already handles as "Plan capacity limit reached"
-- (54000) — the same refusal migration 77 introduced. Expired/past_due/
-- cancelled now fail closed instead of silently upgrading.
--
-- Rationale for choosing fail-closed over "keep the paid plan's limits": a school
-- that stopped paying should be able to add nothing new. Reads, existing data and
-- all existing rows are untouched — only NEW growth is refused, exactly like
-- migration 77. Reactivating the subscription restores capacity immediately
-- because this lookup is evaluated per call.
--
-- Rollback/recovery: re-create the previous body (restore the unconditional
-- 'trial' fallback). No data is written by this migration; reverting re-opens the
-- silent upgrade. Forward-only in practice.
-- ============================================================================

begin;

create or replace function public._plan_internal(p_school uuid)
returns public.subscription_plans
language sql
stable
security definer
set search_path = ''
as $function$
  select p.*
    from public.subscription_plans p
   where p.is_active
     and p.key = coalesce(
       -- an ACTIVE subscription always wins
       (select s.plan_key from public.school_subscriptions s
         where s.school_id = p_school and s.status = 'active'),
       -- trial ONLY for a school that has no subscription row yet (onboarding);
       -- a row that exists but is cancelled/expired/past_due must not re-grant it
       (select 'trial' where not exists (
          select 1 from public.school_subscriptions s where s.school_id = p_school))
     )
$function$;

comment on function public._plan_internal(uuid) is
  'S2-014: active plan, else trial only when the school has no subscription row. A cancelled/expired subscription resolves to no plan so capacity checks fail closed.';

commit;
