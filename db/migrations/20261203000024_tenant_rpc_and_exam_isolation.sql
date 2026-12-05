-- Forward-only migration 68: enforce tenant and caller boundaries on exam headers and RPCs.
drop policy exams_select on public.exams;
create policy exams_select on public.exams for select to authenticated
  using (public.has_permission(school_id, 'results.view')
    or public.my_role_keys(school_id) && array['teacher','academic_officer','headmaster']::text[]);

create or replace function public.notify_announcement(p_school uuid, p_announcement uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_audience text;
  v_title text;
  v_rows int := 0;
  v_count int := 0;
begin
  if not public.has_permission(p_school, 'announcements.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select audience, title into v_audience, v_title from public.announcements
    where school_id = p_school and id = p_announcement and status = 'published';
  if v_audience is null then
    raise exception 'Announcement not found or not published' using errcode = 'P0002';
  end if;

  if v_audience in ('all', 'guardians') then
    insert into public.notifications (school_id, user_id, kind, title, body, link)
    select p_school, g.user_id, 'announcement', v_title, 'Announcement published', '/announcements'
    from public.guardians g
    where g.school_id = p_school and g.user_id is not null;
    get diagnostics v_rows = row_count;
    v_count := v_count + v_rows;
  end if;
  if v_audience in ('all', 'staff') then
    insert into public.notifications (school_id, user_id, kind, title, body, link)
    select p_school, m.user_id, 'announcement', v_title, 'Announcement published', '/announcements'
    from public.school_memberships m
    where m.school_id = p_school and m.status = 'active';
    get diagnostics v_rows = row_count;
    v_count := v_count + v_rows;
  end if;
  return v_count;
end $$;

-- Preserve the canonical migration-17 transition while binding it to an active member
-- or platform administrator. Check deployment drift before applying this migration.
create or replace function public.check_school_subscription(p_school uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  if not (public.is_school_member(p_school) or public.is_platform_admin()) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.school_subscriptions
     set status = 'past_due', changed_at = now()
   where school_id = p_school and status = 'active' and renews_on is not null and renews_on < current_date - 7;
  select status into v from public.school_subscriptions where school_id = p_school;
  return coalesce(v, 'none');
end $$;
revoke all on function public.notify_announcement(uuid,uuid), public.check_school_subscription(uuid) from public, anon;
grant execute on function public.notify_announcement(uuid,uuid), public.check_school_subscription(uuid) to authenticated;
