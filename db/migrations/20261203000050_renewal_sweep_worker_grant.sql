-- ============================================================================
-- S2-013 (Medium): the platform renewal sweep could never run from the cron route.
--
-- /api/cron/platform-renewals runs its jobs through asPlatformAdmin(), which drops
-- to `maintenance_service` (to resolve the automation actor) and then to the
-- application role with that admin's identity before calling:
--
--     select public.mark_lapsed_subscriptions_past_due()   -- reachable
--     select public.run_subscription_renewals()            -- NOT reachable
--
-- run_subscription_renewals() is granted only to `authenticated`, and
-- `maintenance_service` is a NOLOGIN role that is NOT a member of `authenticated`,
-- so `set local role authenticated` inside the route does not help either. Measured
-- on the runtime login:
--
--     maintenance_service -> 42501   authenticated -> 42501   login -> 42501
--
-- Consequence: the renewal sweep raised on every scheduled run, so no school was
-- ever renewed automatically. It was masked by the route's try/catch returning a
-- generic 500 — the same class of defect as S2-012, one layer over.
--
-- Note the safety property that must be preserved: the function requires
-- is_platform_admin(), which is keyed on auth.uid(). Granting it to
-- maintenance_service alone would therefore EXECUTE but always refuse, because the
-- worker role carries no JWT claim. The grant must go to the role the sweep
-- actually calls it as, which is:
--   * `authenticated`  — already granted; used by the platform-admin UI path, where
--     the admin's own identity satisfies is_platform_admin();
--   * `maintenance_service` — so the cron can call it while holding the automation
--     actor's identity claim (set_config('request.jwt.claim.sub', <admin>)).
--
-- Rollback/recovery: revoke the maintenance_service grant. No data is touched.
-- ============================================================================

begin;

grant execute on function public.run_subscription_renewals() to maintenance_service, authenticated;

comment on function public.run_subscription_renewals() is
  'S2-013: callable by maintenance_service (cron, holding the platform automation actor claim) and authenticated (platform admin UI). Still requires is_platform_admin().';

commit;
