-- ============================================================================
-- BATCH 5 — STUDENTS AND GUARDIANS
-- Tables: students, guardians, student_guardians, admissions,
--         student_enrollments, student_documents
-- Children's data is protected twice: staff need students.view; parents need a
-- real guardian link (student_guardians -> guardians.user_id = auth.uid()).
-- ============================================================================

alter table public.school_settings
  add column admission_number_prefix text not null default 'ADM' check (admission_number_prefix ~ '^[A-Z0-9]{2,8}$'),
  add column next_admission_seq bigint not null default 1 check (next_admission_seq >= 1);
grant update (admission_number_prefix) on public.school_settings to authenticated;

create table public.students (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete restrict,
  campus_id uuid,
  admission_number text not null,
  first_name text not null check (char_length(btrim(first_name)) between 1 and 80),
  middle_name text check (middle_name is null or char_length(middle_name) <= 80),
  last_name text not null check (char_length(btrim(last_name)) between 1 and 80),
  gender text not null check (gender in ('female', 'male')),
  date_of_birth date not null check (date_of_birth <= current_date and date_of_birth > date '1990-01-01'),
  status text not null default 'active' check (status in ('active', 'suspended', 'transferred', 'graduated', 'withdrawn', 'archived')),
  admitted_on date not null default current_date,
  nationality text check (nationality is null or char_length(nationality) <= 60),
  address text check (address is null or char_length(address) <= 300),
  previous_school text check (previous_school is null or char_length(previous_school) <= 200),
  photo_path text,
  user_id uuid references auth.users (id) on delete set null, -- optional student-portal login
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (school_id, campus_id) references public.campuses (school_id, id),
  unique (school_id, id),
  unique (school_id, admission_number)
);
create unique index students_portal_user on public.students (school_id, user_id) where user_id is not null;
create index students_school_status_idx on public.students (school_id, status);
create index students_name_idx on public.students (school_id, lower(last_name), lower(first_name));
create trigger students_set_updated_at before update on public.students for each row execute function public.set_updated_at();

create table public.guardians (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete restrict,
  full_name text not null check (char_length(btrim(full_name)) between 2 and 160),
  phone text check (phone is null or char_length(phone) <= 30),
  email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  occupation text check (occupation is null or char_length(occupation) <= 100),
  address text check (address is null or char_length(address) <= 300),
  user_id uuid references auth.users (id) on delete set null, -- optional parent-portal login
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, id)
);
create unique index guardians_portal_user on public.guardians (school_id, user_id) where user_id is not null;
create index guardians_phone_idx on public.guardians (school_id, phone);
create trigger guardians_set_updated_at before update on public.guardians for each row execute function public.set_updated_at();

create table public.student_guardians (
  school_id uuid not null,
  student_id uuid not null,
  guardian_id uuid not null,
  relationship text not null check (relationship in ('mother', 'father', 'guardian', 'grandparent', 'sibling', 'other')),
  is_primary boolean not null default false,
  is_fee_payer boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (student_id, guardian_id),
  foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  foreign key (school_id, guardian_id) references public.guardians (school_id, id) on delete cascade
);
create unique index student_guardians_one_primary on public.student_guardians (student_id) where is_primary;
create index student_guardians_guardian_idx on public.student_guardians (school_id, guardian_id);

create table public.admissions (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete restrict,
  first_name text not null check (char_length(btrim(first_name)) between 1 and 80),
  last_name text not null check (char_length(btrim(last_name)) between 1 and 80),
  gender text not null check (gender in ('female', 'male')),
  date_of_birth date not null check (date_of_birth <= current_date),
  applying_class_id uuid,
  guardian_name text not null check (char_length(btrim(guardian_name)) >= 2),
  guardian_phone text check (guardian_phone is null or char_length(guardian_phone) <= 30),
  status text not null default 'submitted' check (status in ('submitted', 'under_review', 'accepted', 'rejected', 'enrolled')),
  notes text check (notes is null or char_length(notes) <= 1000),
  student_id uuid,
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (school_id, applying_class_id) references public.classes (school_id, id),
  foreign key (school_id, student_id) references public.students (school_id, id)
);
create index admissions_school_status_idx on public.admissions (school_id, status);
create trigger admissions_set_updated_at before update on public.admissions for each row execute function public.set_updated_at();

create table public.student_enrollments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  student_id uuid not null,
  academic_year_id uuid not null,
  class_id uuid not null,
  stream_id uuid,
  status text not null default 'enrolled' check (status in ('enrolled', 'promoted', 'repeated', 'completed', 'left')),
  enrolled_on date not null default current_date,
  ended_on date,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  check (ended_on is null or ended_on >= enrolled_on),
  foreign key (school_id, student_id) references public.students (school_id, id),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id),
  foreign key (school_id, class_id) references public.classes (school_id, id),
  foreign key (school_id, class_id, stream_id) references public.streams (school_id, class_id, id),
  unique (school_id, id)
);
create unique index student_enrollments_one_active on public.student_enrollments (student_id, academic_year_id) where status = 'enrolled';
create index student_enrollments_class_idx on public.student_enrollments (school_id, academic_year_id, class_id) where status = 'enrolled';

create table public.student_documents (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  student_id uuid not null,
  doc_type text not null check (doc_type in ('birth_certificate', 'admission_form', 'previous_report', 'medical', 'photo', 'certificate', 'other')),
  file_path text not null unique,
  file_name text not null check (char_length(file_name) between 1 and 200),
  mime_type text not null check (mime_type in ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 10485760),
  uploaded_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  check (file_path like school_id::text || '/%'), -- storage path is always prefixed by the owning school
  foreign key (school_id, student_id) references public.students (school_id, id) on delete restrict
);
create index student_documents_student_idx on public.student_documents (school_id, student_id);

-- ------------------------------------------------------------------ helpers --
create or replace function public.is_guardian_of(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_school_member(p_school) and exists (
    select 1
    from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
    where sg.school_id = p_school and sg.student_id = p_student and g.user_id = auth.uid()
  );
$$;

create or replace function public.is_own_student(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_school_member(p_school) and exists (
    select 1 from public.students s
    join public.school_settings ss on ss.school_id = s.school_id
    where s.school_id = p_school and s.id = p_student and s.user_id = auth.uid() and ss.student_portal_enabled
  );
$$;

create or replace function public.my_guardian_student_ids(p_school uuid)
returns uuid[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(sg.student_id), '{}')
  from public.student_guardians sg
  join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
  where public.is_school_member(p_school) and sg.school_id = p_school and g.user_id = auth.uid();
$$;

create or replace function public.my_student_id(p_school uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select s.id from public.students s
  join public.school_settings ss on ss.school_id = s.school_id
  where public.is_school_member(p_school) and s.school_id = p_school and s.user_id = auth.uid() and ss.student_portal_enabled
  limit 1;
$$;

revoke all on function public.is_guardian_of(uuid, uuid), public.is_own_student(uuid, uuid),
  public.my_guardian_student_ids(uuid), public.my_student_id(uuid) from public;
grant execute on function public.is_guardian_of(uuid, uuid), public.is_own_student(uuid, uuid),
  public.my_guardian_student_ids(uuid), public.my_student_id(uuid) to authenticated;

-- Atomic, gap-tolerant admission-number generator (row lock on settings).
create or replace function public.students_assign_admission_number()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_prefix text;
  v_seq bigint;
begin
  if new.admission_number is null or btrim(new.admission_number) = '' then
    update public.school_settings set next_admission_seq = next_admission_seq + 1
    where school_id = new.school_id
    returning admission_number_prefix, next_admission_seq - 1 into v_prefix, v_seq;
    if v_prefix is null then raise exception 'School settings not found' using errcode = 'P0002'; end if;
    new.admission_number := v_prefix || '/' || to_char(now(), 'YYYY') || '/' || lpad(v_seq::text, 4, '0');
  end if;
  return new;
end $$;
create trigger students_admission_number before insert on public.students
  for each row execute function public.students_assign_admission_number();

-- Status changes are a separate permission from general edits.
create or replace function public.students_guard_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user in ('authenticated', 'anon') and new.status is distinct from old.status
     and not public.has_permission(new.school_id, 'students.archive') then
    raise exception 'Changing a student status requires students.archive' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger students_guard before update on public.students
  for each row execute function public.students_guard_update();

create trigger audit_students after insert or update or delete on public.students for each row execute function public.audit_row_change();
create trigger audit_guardians after insert or update or delete on public.guardians for each row execute function public.audit_row_change();
create trigger audit_student_guardians after insert or update or delete on public.student_guardians for each row execute function public.audit_row_change();
create trigger audit_admissions after insert or update or delete on public.admissions for each row execute function public.audit_row_change();
create trigger audit_student_enrollments after insert or update or delete on public.student_enrollments for each row execute function public.audit_row_change();
create trigger audit_student_documents after insert or update or delete on public.student_documents for each row execute function public.audit_row_change();

-- ---------------------------------------------------------------------- RLS --
alter table public.students enable row level security;
alter table public.guardians enable row level security;
alter table public.student_guardians enable row level security;
alter table public.admissions enable row level security;
alter table public.student_enrollments enable row level security;
alter table public.student_documents enable row level security;

create policy students_select on public.students for select to authenticated
  using (public.has_permission(school_id, 'students.view') or public.is_guardian_of(school_id, id) or public.is_own_student(school_id, id));
create policy students_insert on public.students for insert to authenticated
  with check (public.has_permission(school_id, 'students.create'));
create policy students_update on public.students for update to authenticated
  using (public.has_permission(school_id, 'students.update'))
  with check (public.has_permission(school_id, 'students.update'));

create policy guardians_select on public.guardians for select to authenticated
  using (public.has_permission(school_id, 'students.view') or public.has_permission(school_id, 'guardians.manage')
         or (user_id = auth.uid() and public.is_school_member(school_id)));
create policy guardians_insert on public.guardians for insert to authenticated
  with check (public.has_permission(school_id, 'guardians.manage'));
create policy guardians_update on public.guardians for update to authenticated
  using (public.has_permission(school_id, 'guardians.manage'))
  with check (public.has_permission(school_id, 'guardians.manage'));

create policy student_guardians_select on public.student_guardians for select to authenticated
  using (public.has_permission(school_id, 'students.view') or public.has_permission(school_id, 'guardians.manage')
         or public.is_guardian_of(school_id, student_id));
create policy student_guardians_write on public.student_guardians for all to authenticated
  using (public.has_permission(school_id, 'guardians.manage'))
  with check (public.has_permission(school_id, 'guardians.manage'));

create policy admissions_all on public.admissions for all to authenticated
  using (public.has_permission(school_id, 'students.create'))
  with check (public.has_permission(school_id, 'students.create'));

create policy student_enrollments_select on public.student_enrollments for select to authenticated
  using (public.has_permission(school_id, 'students.view') or public.is_guardian_of(school_id, student_id) or public.is_own_student(school_id, student_id));
create policy student_enrollments_insert on public.student_enrollments for insert to authenticated
  with check (public.has_permission(school_id, 'students.create') or public.has_permission(school_id, 'students.update'));
create policy student_enrollments_update on public.student_enrollments for update to authenticated
  using (public.has_permission(school_id, 'students.update'))
  with check (public.has_permission(school_id, 'students.update'));

create policy student_documents_select on public.student_documents for select to authenticated
  using (public.has_permission(school_id, 'documents.view'));
create policy student_documents_insert on public.student_documents for insert to authenticated
  with check (public.has_permission(school_id, 'documents.manage'));
create policy student_documents_delete on public.student_documents for delete to authenticated
  using (public.has_permission(school_id, 'documents.manage'));

grant select, insert on public.students to authenticated;
grant update (campus_id, first_name, middle_name, last_name, gender, date_of_birth, status, nationality, address, previous_school, photo_path)
  on public.students to authenticated;
grant select, insert on public.guardians to authenticated;
grant update (full_name, phone, email, occupation, address) on public.guardians to authenticated;
grant select, insert, update, delete on public.student_guardians to authenticated;
grant select, insert, update on public.admissions to authenticated;
grant select, insert on public.student_enrollments to authenticated;
grant update (stream_id, status, ended_on) on public.student_enrollments to authenticated;
grant select, insert, delete on public.student_documents to authenticated;

-- ------------------------------------------------ portal account linking --
create or replace function public.link_portal_account(p_school uuid, p_kind text, p_record uuid, p_email text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_target uuid;
  v_role uuid;
  v_membership uuid;
  v_role_key text := case p_kind when 'guardian' then 'parent' else 'student' end;
begin
  if p_kind not in ('guardian', 'student') then raise exception 'Invalid kind' using errcode = '22023'; end if;
  if not public.has_permission(p_school, 'members.manage')
     or not public.has_permission(p_school, case p_kind when 'guardian' then 'guardians.manage' else 'students.update' end) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind = 'student' and not exists (select 1 from public.school_settings where school_id = p_school and student_portal_enabled) then
    raise exception 'The student portal is not enabled for this school' using errcode = '55000';
  end if;
  select id into v_target from auth.users where lower(email) = lower(btrim(p_email));
  if v_target is null then
    raise exception 'No account exists for that email. Ask the person to create an account first.' using errcode = 'P0002';
  end if;
  -- A school staff account must not silently become a parent link of its own children list
  -- (kept simple: linking is allowed, roles are additive and permission-free).
  if p_kind = 'guardian' then
    update public.guardians set user_id = v_target where school_id = p_school and id = p_record;
  else
    update public.students set user_id = v_target where school_id = p_school and id = p_record;
  end if;
  if not found then raise exception 'Record not found' using errcode = 'P0002'; end if;

  select id into v_membership from public.school_memberships where school_id = p_school and user_id = v_target;
  if v_membership is null then
    insert into public.school_memberships (school_id, user_id, status, created_by)
    values (p_school, v_target, 'active', auth.uid()) returning id into v_membership;
  end if;
  select id into v_role from public.roles where school_id = p_school and key = v_role_key;
  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by)
  values (p_school, v_membership, v_role, auth.uid()) on conflict do nothing;
  perform public.write_audit(p_school, 'portal.account_linked', p_kind, p_record::text, '{}'::jsonb);
end $$;
revoke all on function public.link_portal_account(uuid, text, uuid, text) from public;
grant execute on function public.link_portal_account(uuid, text, uuid, text) to authenticated;
