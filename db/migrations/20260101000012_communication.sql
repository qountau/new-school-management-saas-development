-- ============================================================================
-- BATCH 10 — COMMUNICATION
-- Tables: announcements, message_outbox, notifications.
-- The provider layer is deliberately NOT a vendor integration (no SMS/SMTP in
-- this environment): message_outbox stores what should be delivered, with a
-- status that only a delivery worker may move to 'sent'/'failed'. The school
-- UI creates messages and sees their delivery status; nothing is faked.
-- Announcements are school-wide notices: drafts and published only.
-- ============================================================================

-- New permission key for direct messaging (announcements.manage already exists).
insert into public.permissions (key, module, description) values
  ('messages.send', 'communication', 'Send messages to guardians')
on conflict (key) do nothing;

create table public.announcements (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 3 and 160),
  body text not null check (char_length(btrim(body)) between 3 and 4000),
  audience text not null default 'all' check (audience in ('all', 'staff', 'guardians')),
  status text not null default 'published' check (status in ('draft', 'published')),
  publish_on date not null default current_date,
  created_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create index announcements_school_idx on public.announcements (school_id, publish_on desc, created_at desc);

create table public.message_outbox (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  student_id uuid,
  guardian_id uuid,
  subject text not null check (char_length(btrim(subject)) between 2 and 160),
  body text not null check (char_length(btrim(body)) between 2 and 2000),
  channel text not null default 'sms' check (channel in ('sms', 'email')),
  status text not null default 'queued' check (status in ('queued', 'sent', 'failed')),
  sent_at timestamptz,
  error_note text check (error_note is null or char_length(error_note) <= 300),
  created_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  foreign key (school_id, guardian_id) references public.guardians (school_id, id) on delete cascade,
  unique (school_id, id),
  check (guardian_id is not null or student_id is not null)
);
create index message_outbox_school_idx on public.message_outbox (school_id, created_at desc);
create index message_outbox_guardian_idx on public.message_outbox (school_id, guardian_id, created_at desc);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('announcement', 'message', 'result', 'ticket')),
  title text not null check (char_length(title) <= 160),
  body text not null check (char_length(body) <= 500),
  link text check (link is null or link ~ '^/[a-zA-Z0-9/_?=&-]*$'),
  read_at timestamptz,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create index notifications_unread_idx on public.notifications (user_id, read_at nulls first, created_at desc);

alter table public.announcements enable row level security;
alter table public.message_outbox enable row level security;
alter table public.notifications enable row level security;

create policy announcements_select on public.announcements for select to authenticated
  using (
    public.is_school_member(school_id)
    and (status = 'published' or public.has_permission(school_id, 'announcements.manage'))
  );
create policy announcements_insert on public.announcements for insert to authenticated
  with check (public.has_permission(school_id, 'announcements.manage') and created_by = auth.uid());
create policy announcements_update on public.announcements for update to authenticated
  using (public.has_permission(school_id, 'announcements.manage'))
  with check (public.has_permission(school_id, 'announcements.manage'));
create policy announcements_delete on public.announcements for delete to authenticated
  using (public.has_permission(school_id, 'announcements.manage'));

-- Staff with the permission see the whole outbox (delivery oversight); a
-- guardian sees only messages addressed to them (their user_id on the row).
create policy message_outbox_select on public.message_outbox for select to authenticated
  using (
    public.has_permission(school_id, 'messages.send')
    or exists (
      select 1 from public.guardians g
      where g.school_id = message_outbox.school_id and g.id = message_outbox.guardian_id and g.user_id = auth.uid()
    )
  );
create policy message_outbox_insert on public.message_outbox for insert to authenticated
  with check (public.has_permission(school_id, 'messages.send') and created_by = auth.uid());

-- Notifications are strictly private to their recipient.
create policy notifications_select on public.notifications for select to authenticated
  using (user_id = auth.uid());
create policy notifications_update on public.notifications for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

grant select, insert, update, delete on public.announcements to authenticated;
grant select, insert on public.message_outbox to authenticated;
grant select, update on public.notifications to authenticated;

create trigger audit_announcements after insert or update or delete on public.announcements
  for each row execute function public.audit_row_change();
create trigger audit_message_outbox after insert on public.message_outbox
  for each row execute function public.audit_row_change();

-- Fan-out: publishing an announcement creates one notification per guardian
-- with a portal account, plus one per staff member, inside the same transaction.
create or replace function public.notify_announcement(p_school uuid, p_announcement uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_audience text;
  v_title text;
  v_rows int := 0;
  v_count int := 0;
begin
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

-- Queues a message to every guardian of a student and (if they have a portal
-- account) notifies them in-app. The outbox row is the audit record; delivery
-- status is set only by the (future) provider worker.
create or replace function public.send_message(
  p_school uuid, p_student uuid, p_subject text, p_body text, p_channel text default 'sms'
) returns int language plpgsql security definer set search_path = '' as $$
declare
  v_count int := 0;
  v_guardian record;
begin
  if not public.has_permission(p_school, 'messages.send') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_channel not in ('sms', 'email') then
    raise exception 'Invalid channel' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_subject, ''))) < 2 or char_length(btrim(coalesce(p_body, ''))) < 2 then
    raise exception 'Subject and body are required' using errcode = '22023';
  end if;
  if not exists (select 1 from public.students where school_id = p_school and id = p_student) then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;

  for v_guardian in
    select sg.guardian_id, g.user_id
    from public.student_guardians sg
    join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
    where sg.school_id = p_school and sg.student_id = p_student
  loop
    insert into public.message_outbox (school_id, student_id, guardian_id, subject, body, channel, created_by)
    values (p_school, p_student, v_guardian.guardian_id, btrim(p_subject), btrim(p_body), p_channel, auth.uid());
    v_count := v_count + 1;
    if v_guardian.user_id is not null then
      insert into public.notifications (school_id, user_id, kind, title, body)
      values (p_school, v_guardian.user_id, 'message', btrim(p_subject), left(btrim(p_body), 500));
    end if;
  end loop;
  if v_count = 0 then
    raise exception 'The student has no guardians recorded' using errcode = 'P0002';
  end if;
  return v_count;
end $$;

revoke all on function public.notify_announcement(uuid, uuid), public.send_message(uuid, uuid, text, text, text) from public;
grant execute on function public.notify_announcement(uuid, uuid), public.send_message(uuid, uuid, text, text, text) to authenticated;
