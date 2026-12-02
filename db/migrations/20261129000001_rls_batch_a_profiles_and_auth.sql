-- ============================================================================
-- Batch A (docs/SECURITY-ROLLOUT.md) — smallest write paths first.
--
-- 1) profiles: the member updates their OWN profile (e.g. setLanguage writes
--    preferred_language). The existing profiles_update_own policy restricts the
--    row to id = auth.uid(), so the missing piece is only the table-level
--    privilege that `npm run audit:rls` checks. Nothing else is opened up:
--    other people's profiles remain unreadable/unwritable through that policy.
grant update on public.profiles to authenticated;

-- 2) Registration must NOT auto-link portal accounts by email alone. That block
--    in src/app/(auth)/actions.ts let anyone who registered with a guardian's
--    email address read that guardian's children (the sandbox auth has no
--    verified-email signal, and even verified emails prove inbox control once —
--    not an intended ongoing delegation). Portal access is granted ONLY through
--    a single-use invitation (migration 20261129000005) that staff hand to the
--    parent, or through public.link_portal_account() by an authorised staff
--    member. The application code is changed accordingly in the same release.
-- ============================================================================
