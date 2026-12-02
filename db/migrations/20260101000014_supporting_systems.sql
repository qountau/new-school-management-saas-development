-- ============================================================================
-- BATCH 12 — SUPPORTING SYSTEMS
-- Tables: timetable_slots, uploaded_files, support_tickets, ticket_replies,
--         system_settings, platform_audit_logs.
-- Timetable: one slot per (class, stream, weekday, period). Streams inherit
--   the class timetable when stream_id is null.
-- Files: uploaded_files replaces the "metadata-only" pattern with a full
--   sandbox implementation — bytes go to local storage under
--   uploads/<school_id>/..., with SHA-256 integrity, size caps and MIME
--   allow-list. On Supabase the same table becomes the metadata source and the
--   bytes move to Storage (see supabase/storage/policies.sql, already shipped).
-- Tickets: schools ask for help; replies thread. Statuses mirror the school
--   workflow (open -> in_progress -> resolved | closed).
-- Platform audit: append-only operational log for platform admin actions
--   (plan changes, school status changes), kept separate from tenant data.
-- ============================================================================

-- ---------------------------------------------------------------- timetable --
create table public.timetable_slots (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  academic_year_id uuid not null,
  class_id uuid not null,
  stream_id uuid,
  weekday smallint not null check (weekday between 1 and 7),   -- ISO: 1 = Monday
  period smallint not null check (period between 1 and 12),
  subject_id uuid,
  membership_id uuid,                                          -- assigned teacher, optional
  room text check (room is null or char_length(room) <= 40),
  starts_at time not null,
  ends_at time not null,
  check (ends_at > starts_at),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id) on delete cascade,
  foreign key (school_id, class_id) references public.classes (school_id, id) on delete cascade,
  foreign key (school_id, class_id, stream_id) references public.streams (school_id, class_id, id) on delete cascade,
  foreign key (school_id, subject_id) references public.subjects (school_id, id) on delete set null,
  foreign key (school_id, membership_id) references public.school_memberships (school_id, id) on delete set null,
  unique (school_id, id)
);
create unique index timetable_slots_unique on public.timetable_slots (
  academic_year_id, class_id, coalesce(stream_id, '00000000-0000-0000-0000-000000000000'::uuid), weekday, period
);
create index timetable_slots_class_idx on public.timetable_slots (school_id, class_id, weekday, period);

alter table public.timetable_slots enable row level security;
create policy timetable_slots_select on public.timetable_slots for select to authenticated
  using (public.is_school_member(school_id));
create policy timetable_slots_write on public.timetable_slots for all to authenticated
  using (public.has_permission(school_id, 'academics.manage'))
  with check (public.has_permission(school_id, 'academics.manage'));
grant select, insert, update, delete on public.timetable_slots to authenticated;
create trigger audit_timetable_slots after insert or update or delete on public.timetable_slots
  for each row execute function public.audit_row_change();

-- -------------------------------------------------------------- files ------
-- Bytes in the sandbox live under uploads/<school>/; the path CHECK keeps the
-- tenant boundary explicit even before storage policies run.
create table public.uploaded_files (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  student_id uuid,
  uploaded_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  purpose text not null default 'student_document' check (purpose in ('student_document', 'school_asset')),
  doc_type text check (doc_type in ('birth_certificate', 'admission_form', 'previous_report', 'medical', 'photo', 'certificate', 'other')),
  file_name text not null check (char_length(file_name) between 1 and 200),
  mime_type text not null check (mime_type in ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes int not null check (size_bytes between 1 and 10485760),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  storage_path text not null check (storage_path ~ ('^uploads/' || school_id::text || '/')),
  created_at timestamptz not null default now(),
  foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  unique (school_id, id),
  unique (school_id, storage_path)
);
create index uploaded_files_student_idx on public.uploaded_files (school_id, student_id);

alter table public.uploaded_files enable row level security;
create policy uploaded_files_select on public.uploaded_files for select to authenticated
  using (
    public.has_permission(school_id, 'documents.view')
    or (student_id is not null and (public.is_guardian_of(school_id, student_id) or public.is_own_student(school_id, student_id)))
  );
create policy uploaded_files_insert on public.uploaded_files for insert to authenticated
  with check (public.has_permission(school_id, 'documents.manage') and uploaded_by = auth.uid());
create policy uploaded_files_delete on public.uploaded_files for delete to authenticated
  using (public.has_permission(school_id, 'documents.manage'));
grant select, insert, delete on public.uploaded_files to authenticated;
create trigger audit_uploaded_files after insert or delete on public.uploaded_files
  for each row execute function public.audit_row_change();

-- ------------------------------------------------------------- tickets -----
alter table public.school_settings
  add column next_ticket_seq bigint not null default 1 check (next_ticket_seq >= 1);

create table public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  ticket_number bigint not null,
  subject text not null check (char_length(btrim(subject)) between 3 and 160),
  body text not null check (char_length(btrim(body)) between 10 and 4000),
  category text not null default 'other' check (category in ('billing', 'technical', 'data', 'training', 'other')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved', 'closed')),
  created_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (school_id, id),
  unique (school_id, ticket_number)
);
create index support_tickets_school_idx on public.support_tickets (school_id, status, created_at desc);

create table public.ticket_replies (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  ticket_id uuid not null,
  author_user_id uuid not null default auth.uid() references auth.users (id) on delete restrict,
  from_platform boolean not null default false,
  body text not null check (char_length(btrim(body)) between 2 and 4000),
  created_at timestamptz not null default now(),
  foreign key (school_id, ticket_id) references public.support_tickets (school_id, id) on delete cascade,
  unique (school_id, id)
);
create index ticket_replies_ticket_idx on public.ticket_replies (school_id, ticket_id, created_at);

alter table public.support_tickets enable row level security;
alter table public.ticket_replies enable row level security;

create policy support_tickets_select on public.support_tickets for select to authenticated
  using (public.is_school_member(school_id) or public.is_platform_admin());
create policy support_tickets_insert on public.support_tickets for insert to authenticated
  with check (public.is_school_member(school_id) and created_by = auth.uid());
create policy support_tickets_update on public.support_tickets for update to authenticated
  using (public.is_school_member(school_id) or public.is_platform_admin())
  with check (public.is_school_member(school_id) or public.is_platform_admin());

create policy ticket_replies_select on public.ticket_replies for select to authenticated
  using (public.is_school_member(school_id) or public.is_platform_admin());
create policy ticket_replies_insert on public.ticket_replies for insert to authenticated
  with check (public.is_school_member(school_id) or public.is_platform_admin());

grant select, insert, update on public.support_tickets to authenticated;
grant select, insert on public.ticket_replies to authenticated;
create trigger support_tickets_set_updated_at before update on public.support_tickets
  for each row execute function public.set_updated_at();
create trigger audit_support_tickets after insert or update on public.support_tickets
  for each row execute function public.audit_row_change();

-- Ticket numbers are sequential per school, generated exactly like admission
-- numbers: an atomic UPDATE ... RETURNING on school_settings. The unique
-- (school_id, ticket_number) constraint catches any race that slips through.
create or replace function public.tickets_assign_number()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_seq bigint;
begin
  if new.ticket_number is null then
    update public.school_settings set next_ticket_seq = next_ticket_seq + 1
    where school_id = new.school_id
    returning next_ticket_seq - 1 into v_seq;
    if v_seq is null then raise exception 'School settings not found' using errcode = 'P0002'; end if;
    new.ticket_number := v_seq;
  end if;
  return new;
end $$;
create trigger tickets_assign_number before insert on public.support_tickets
  for each row execute function public.tickets_assign_number();

-- --------------------------------------------------- platform operations --
-- System-wide settings (reference data, seeded): support banner, plan info.
create table public.system_settings (
  key text primary key check (key ~ '^[a-z_]{3,40}$'),
  value text not null check (char_length(value) <= 500),
  updated_at timestamptz not null default now()
);
alter table public.system_settings enable row level security;
create policy system_settings_select on public.system_settings for select to authenticated using (true);
grant select on public.system_settings to authenticated;

-- Platform audit: append-only, platform-admin readable, school-safe (metadata only).
create table public.platform_audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid references auth.users (id) on delete set null,
  school_id uuid,
  action text not null check (char_length(action) <= 80),
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index platform_audit_logs_school_idx on public.platform_audit_logs (school_id, created_at desc);

alter table public.platform_audit_logs enable row level security;
alter table public.platform_audit_logs force row level security;
create policy platform_audit_logs_select on public.platform_audit_logs for select to authenticated
  using (public.is_platform_admin());
-- INSERT only through the write_platform_audit() SECURITY DEFINER function.
grant select on public.platform_audit_logs to authenticated;

create or replace function public.write_platform_audit(p_action text, p_school uuid, p_entity text, p_metadata jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  insert into public.platform_audit_logs (actor_user_id, school_id, action, entity_id, metadata)
  values (auth.uid(), p_school, left(p_action, 80), left(coalesce(p_entity, ''), 120), coalesce(p_metadata, '{}'::jsonb));
end $$;
revoke all on function public.write_platform_audit(text, uuid, text, jsonb) from public;
grant execute on function public.write_platform_audit(text, uuid, text, jsonb) to authenticated;
