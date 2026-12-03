-- Bind support-reply identity and platform provenance at the database boundary.
-- School members may write ordinary replies only; platform-origin replies require
-- platform administration. Every reply author must be the authenticated subject.

drop policy if exists ticket_replies_insert on public.ticket_replies;
create policy ticket_replies_insert on public.ticket_replies for insert to authenticated
  with check (
    author_user_id = auth.uid()
    and (
      (public.is_school_member(school_id) and from_platform = false)
      or (public.is_platform_admin() and from_platform = true)
    )
  );
