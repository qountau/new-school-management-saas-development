-- Section 4 (S4-07) — support tickets and announcements are scoped to the right people.
--
-- MEASURED BEFORE, on a fresh database:
--
--   * a teacher could read a PARENT's support ticket, body included (1 row), because
--     `support_tickets_select` was `is_school_member(school_id) OR is_platform_admin()`,
--     and `ticket_replies_select` was the same. The DAL adds no scoping either
--     (`ticketDetail` selects by school + id only), so a support ticket — which routinely
--     contains "my child is unwell", a billing dispute or a safeguarding note — was visible
--     to every member of the school including other parents and the PTA.
--   * a parent could read a `staff`-audience announcement (1 row): the column and its CHECK
--     exist and the notification fan-out honours the audience, but the RLS predicate never
--     looked at it.
--
-- Scope: a ticket is visible to the person who raised it and to school staff; an
-- announcement is visible to its audience. (There is no `assigned_to` column, so "the person
-- handling it" is not modelled — staff see all support in their school, which is what the
-- support screen is for.)
--
-- A note on how "staff" is decided: a member counts as staff when they hold a membership
-- whose system role is not the portal-only `parent`/`student` role. That is the same split
-- the UI uses, expressed once here.

create or replace function public.is_school_staff(p_school uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.school_memberships m
    join public.membership_roles mr on mr.membership_id = m.id
    join public.roles r on r.id = mr.role_id
    where m.school_id = p_school
      and m.user_id = auth.uid()
      and m.status = 'active'
      and r.key not in ('parent', 'student')
  )
$$;

revoke all on function public.is_school_staff(uuid) from public;
grant execute on function public.is_school_staff(uuid) to authenticated;

-- Does this member own the guardianship that makes them a "guardian" in this school?
create or replace function public.is_school_guardian(p_school uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.guardians g
    where g.school_id = p_school and g.user_id = auth.uid()
  )
$$;

revoke all on function public.is_school_guardian(uuid) from public;
grant execute on function public.is_school_guardian(uuid) to authenticated;

-- ---------- support tickets ----------

drop policy if exists support_tickets_select on public.support_tickets;
create policy support_tickets_select on public.support_tickets for select to authenticated
  using (
    case
      when public.is_platform_admin() then true
      when not public.is_school_member(school_id) then false
      -- the person who raised it can always see their own
      when created_by = auth.uid() then true
      -- otherwise only school staff who administer support
      else public.is_school_staff(school_id)
    end
  );

-- Unchanged in substance: S1-016 established that only the author (or a platform admin)
-- may rewrite a ticket. Widening SELECT visibility to staff must NOT widen this, or staff
-- could silently resolve a parent's complaint.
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

-- A reply inherits the visibility of its ticket.
drop policy if exists ticket_replies_select on public.ticket_replies;
create policy ticket_replies_select on public.ticket_replies for select to authenticated
  using (exists (
    select 1 from public.support_tickets t
    where t.school_id = ticket_replies.school_id and t.id = ticket_replies.ticket_id
  ));

-- Authorship is unchanged from migration 20261203000012: you may only speak as yourself,
-- and only a platform admin may set `from_platform`. The visibility check is added: you
-- may only reply to a ticket you are allowed to see, so a parent cannot attach a reply to
-- a stranger's ticket simply by knowing its id.
drop policy if exists ticket_replies_insert on public.ticket_replies;
create policy ticket_replies_insert on public.ticket_replies for insert to authenticated
  with check (
    author_user_id = auth.uid()
    and (
      (public.is_school_member(school_id) and from_platform = false)
      or (public.is_platform_admin() and from_platform = true)
    )
    and exists (
      select 1 from public.support_tickets t
      where t.school_id = ticket_replies.school_id and t.id = ticket_replies.ticket_id
    )
  );

-- ---------- announcements ----------

drop policy if exists announcements_select on public.announcements;
create policy announcements_select on public.announcements for select to authenticated
  using (
    public.is_school_member(school_id)
    and (
      public.has_permission(school_id, 'announcements.manage')
      or (
        status = 'published'
        and case audience
          when 'staff' then public.is_school_staff(school_id)
          when 'guardians' then public.is_school_guardian(school_id)
          else true
        end
      )
    )
  );
