-- Section 4 (S4-07, owner decision) — a support ticket is visible to its author, the
-- headmaster/school admin, and the specific role that category routes to.
--
-- The previous migration (20261203000094) narrowed tickets from "every school member" to
-- "the author and school staff". The owner asked for a stricter rule:
--
--   billing   -> accountant (bursar)
--   technical -> school_admin
--   data      -> school_admin
--   training  -> academic_officer
--   other     -> headmaster
--
-- A headmaster and a school admin see every ticket: they are accountable for the school's
-- support queue. Nobody else sees a ticket they did not write, which means a teacher no
-- longer reads a family's billing dispute.
--
-- Note the consequence a reader should be able to predict: if a school has no bursar, nobody
-- but the author, headmaster and school admin can see a billing ticket. That is intentional —
-- a missing role should surface as "nobody is answering billing", not as silent over-exposure.

create or replace function public.routed_roles_for_ticket_category(p_category text)
returns text[] language sql immutable set search_path = '' as $$
  select case p_category
    when 'billing'   then array['accountant']
    when 'technical' then array['school_admin']
    when 'data'      then array['school_admin']
    when 'training'  then array['academic_officer']
    else array['headmaster']
  end
$$;

revoke all on function public.routed_roles_for_ticket_category(text) from public, anon;
grant execute on function public.routed_roles_for_ticket_category(text) to authenticated;

-- Headmaster and school admin answer for the whole queue.
create or replace function public.is_school_leader(p_school uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  -- `school_owner` holds the '*' permission set and is the account holder, so it must be
  -- here: MEASURED, the school owner could not create a ticket at all while this list
  -- omitted it, because the INSERT policy's `returning` needs the new row to be visible.
  select public.my_role_keys(p_school) && array['school_owner', 'headmaster', 'school_admin']::text[]
$$;

revoke all on function public.is_school_leader(uuid) from public, anon;
grant execute on function public.is_school_leader(uuid) to authenticated;

-- The whole rule in one place, so the policy and the DAL can be checked against each other.
--
-- It takes the ticket's OWN columns rather than looking the row up again. MEASURED: an
-- earlier version read `from support_tickets t where t.id = p_ticket`, and then
-- `insert into support_tickets ... returning id` failed with 42501 for EVERY user — the
-- school owner, a school admin and a platform admin alike — while the same insert without
-- RETURNING succeeded. Postgres validates RETURNING against the SELECT policy, and a
-- sub-select inside a policy cannot see the row its own statement is inserting, even in a
-- VOLATILE function. Passing the columns avoids the self-read entirely.
create or replace function public.may_view_support_ticket(p_school uuid, p_created_by uuid, p_category text)
returns boolean language sql stable security definer set search_path = '' as $$
  select case
    when public.is_platform_admin() then true
    when not public.is_school_member(p_school) then false
    when p_created_by = auth.uid() then true
    when public.is_school_leader(p_school) then true
    else public.my_role_keys(p_school) && public.routed_roles_for_ticket_category(p_category)
  end
$$;

revoke all on function public.may_view_support_ticket(uuid, uuid, text) from public, anon;
grant execute on function public.may_view_support_ticket(uuid, uuid, text) to authenticated;

-- A by-id form for the DAL, where the row always already exists.
create or replace function public.may_view_support_ticket_id(p_school uuid, p_ticket uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select public.may_view_support_ticket(t.school_id, t.created_by, t.category)
    from public.support_tickets t
    where t.school_id = p_school and t.id = p_ticket
  ), false)
$$;

revoke all on function public.may_view_support_ticket_id(uuid, uuid) from public, anon;
grant execute on function public.may_view_support_ticket_id(uuid, uuid) to authenticated;

drop policy if exists support_tickets_select on public.support_tickets;
create policy support_tickets_select on public.support_tickets for select to authenticated
  using (public.may_view_support_ticket(school_id, created_by, category));

-- Replies inherit the ticket's routing. The ticket already exists here, so the sub-select is
-- safe.
drop policy if exists ticket_replies_select on public.ticket_replies;
create policy ticket_replies_select on public.ticket_replies for select to authenticated
  using (exists (
    select 1 from public.support_tickets t
    where t.school_id = ticket_replies.school_id
      and t.id = ticket_replies.ticket_id
      and public.may_view_support_ticket(t.school_id, t.created_by, t.category)
  ));
