-- ============================================================================
-- Section 1 / cycle R4 — finding S1-016
--
-- support_tickets rows are per-school, but ownership was never modelled: any
-- member could rewrite ANY ticket of the school (the existing update policy only
-- checked is_school_member), and the school-side action
-- (src/app/(app)/support/actions.ts closeTicketAction) had no ownership check
-- either. Proven before the fix, a parent (permission-free 'parent' role):
--
--   update public.support_tickets
--      set body='Rewritten: please refund the school fees to my personal number',
--          priority='high', status='resolved'
--    where id = <the owner's ticket>
--   -> allowed, status became 'resolved', priority 'high'
--
-- That destroys the audit trail of a support conversation and lets one member
-- close or resolve someone else's complaint. Replies already bind authorship
-- (migration 20261203000012); tickets do not.
--
-- Fix: authors own their tickets, platform admins own the platform review of
-- them, and the app action proves ownership explicitly.
-- ============================================================================

drop policy if exists support_tickets_update on public.support_tickets;
create policy support_tickets_update on public.support_tickets for update to authenticated
  using (
    public.is_platform_admin()
    or (public.is_school_member(school_id) and created_by = auth.uid())
  )
  with check (
    public.is_platform_admin()
    or (public.is_school_member(school_id) and created_by = auth.uid())
  );

-- A member may only touch their own tickets. Platform staff keep the review
-- queue; they never borrow a tenant's identity.
create or replace function public.can_edit_support_ticket(p_school uuid, p_ticket uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select public.is_school_member(t.school_id) and t.created_by = auth.uid()
    from public.support_tickets t
    where t.school_id = p_school and t.id = p_ticket
  ), false);
$$;
-- Never PUBLIC: only signed-in tenants execute this helper.
revoke all on function public.can_edit_support_ticket(uuid, uuid) from public, anon, better_auth_runtime;
grant execute on function public.can_edit_support_ticket(uuid, uuid) to authenticated;
