-- ============================================================================
-- BATCH 7 — ATTENDANCE
-- Tables: attendance_sessions, attendance_records, attendance_corrections
-- Records are insert-only. The ONLY way to change a submitted status is
-- correct_attendance(), which needs attendance.correct and writes a
-- correction row (old status, new status, reason, who, when).
-- ============================================================================

create table public.attendance_sessions (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  class_id uuid not null,
  stream_id uuid,
  attendance_date date not null,
  taken_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  foreign key (school_id, class_id) references public.classes (school_id, id),
  foreign key (school_id, class_id, stream_id) references public.streams (school_id, class_id, id),
  unique (school_id, id)
);
create unique index attendance_sessions_unique on public.attendance_sessions (
  school_id, class_id, coalesce(stream_id, '00000000-0000-0000-0000-000000000000'::uuid), attendance_date
);
create index attendance_sessions_date_idx on public.attendance_sessions (school_id, attendance_date);

create table public.attendance_records (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  session_id uuid not null,
  student_id uuid not null,
  status text not null check (status in ('present', 'absent', 'late', 'excused')),
  note text check (note is null or char_length(note) <= 300),
  marked_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  marked_at timestamptz not null default now(),
  foreign key (school_id, session_id) references public.attendance_sessions (school_id, id) on delete restrict,
  foreign key (school_id, student_id) references public.students (school_id, id) on delete restrict,
  unique (school_id, id),
  unique (session_id, student_id)
);
create index attendance_records_student_idx on public.attendance_records (school_id, student_id);

create table public.attendance_corrections (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  record_id uuid not null,
  old_status text not null,
  new_status text not null check (new_status in ('present', 'absent', 'late', 'excused')),
  reason text not null check (char_length(btrim(reason)) >= 5 and char_length(reason) <= 300),
  corrected_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  corrected_at timestamptz not null default now(),
  check (old_status <> new_status),
  foreign key (school_id, record_id) references public.attendance_records (school_id, id) on delete restrict
);
create index attendance_corrections_record_idx on public.attendance_corrections (school_id, record_id);

alter table public.attendance_sessions enable row level security;
alter table public.attendance_records enable row level security;
alter table public.attendance_corrections enable row level security;

create policy attendance_sessions_select on public.attendance_sessions for select to authenticated
  using (public.has_permission(school_id, 'attendance.view'));
create policy attendance_sessions_insert on public.attendance_sessions for insert to authenticated
  with check (public.has_permission(school_id, 'attendance.record') and taken_by = auth.uid());

create policy attendance_records_select on public.attendance_records for select to authenticated
  using (public.has_permission(school_id, 'attendance.view') or public.is_guardian_of(school_id, student_id) or public.is_own_student(school_id, student_id));
create policy attendance_records_insert on public.attendance_records for insert to authenticated
  with check (public.has_permission(school_id, 'attendance.record') and marked_by = auth.uid());

create policy attendance_corrections_select on public.attendance_corrections for select to authenticated
  using (public.has_permission(school_id, 'attendance.view'));

grant select, insert on public.attendance_sessions to authenticated;
grant select, insert on public.attendance_records to authenticated;
grant select on public.attendance_corrections to authenticated;

create trigger audit_attendance_sessions after insert on public.attendance_sessions for each row execute function public.audit_row_change();
create trigger audit_attendance_corrections after insert on public.attendance_corrections for each row execute function public.audit_row_change();

create or replace function public.correct_attendance(p_school uuid, p_record uuid, p_new_status text, p_reason text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_old text;
  v_id uuid;
begin
  if not public.has_permission(p_school, 'attendance.correct') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_new_status not in ('present', 'absent', 'late', 'excused') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  select status into v_old from public.attendance_records where school_id = p_school and id = p_record for update;
  if v_old is null then raise exception 'Attendance record not found' using errcode = 'P0002'; end if;
  if v_old = p_new_status then raise exception 'The status is already %', v_old using errcode = '22023'; end if;
  update public.attendance_records set status = p_new_status where school_id = p_school and id = p_record;
  insert into public.attendance_corrections (school_id, record_id, old_status, new_status, reason, corrected_by)
  values (p_school, p_record, v_old, p_new_status, btrim(p_reason), auth.uid())
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.correct_attendance(uuid, uuid, text, text) from public;
grant execute on function public.correct_attendance(uuid, uuid, text, text) to authenticated;
