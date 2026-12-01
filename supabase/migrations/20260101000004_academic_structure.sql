-- ============================================================================
-- BATCH 4 — ACADEMIC STRUCTURE
-- Tables: academic_years, terms, classes, streams, subjects, class_subjects,
--         teacher_assignments
-- Every child references its parent through (school_id, id) so a record can
-- never point at another school's parent. Structure is readable by any active
-- member of the school; only academics.manage may change it.
-- ============================================================================

create table public.academic_years (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 60),
  starts_on date not null,
  ends_on date not null,
  is_current boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_on > starts_on),
  unique (school_id, id),
  unique (school_id, name)
);
create unique index academic_years_one_current on public.academic_years (school_id) where is_current;

create table public.terms (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  academic_year_id uuid not null,
  name text not null check (char_length(btrim(name)) between 2 and 60),
  term_number smallint not null check (term_number between 1 and 6),
  starts_on date not null,
  ends_on date not null,
  is_current boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_on > starts_on),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id) on delete cascade,
  unique (school_id, id),
  unique (academic_year_id, term_number)
);
create unique index terms_one_current on public.terms (school_id) where is_current;

create table public.classes (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  campus_id uuid,
  name text not null check (char_length(btrim(name)) between 1 and 60),
  level_group text not null check (level_group in ('primary', 'secondary')),
  level_order smallint not null default 1 check (level_order between 1 and 20),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (school_id, campus_id) references public.campuses (school_id, id),
  unique (school_id, id),
  unique (school_id, name)
);

create table public.streams (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  class_id uuid not null,
  name text not null check (char_length(btrim(name)) between 1 and 40),
  capacity smallint check (capacity is null or capacity between 1 and 500),
  created_at timestamptz not null default now(),
  foreign key (school_id, class_id) references public.classes (school_id, id) on delete cascade,
  unique (school_id, id),
  unique (school_id, class_id, id), -- lets other tables prove stream ∈ class ∈ school
  unique (class_id, name)
);

create table public.subjects (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 80),
  code text check (code is null or char_length(code) <= 20),
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create unique index subjects_name_per_school on public.subjects (school_id, lower(name));

create table public.class_subjects (
  school_id uuid not null,
  class_id uuid not null,
  subject_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (class_id, subject_id),
  foreign key (school_id, class_id) references public.classes (school_id, id) on delete cascade,
  foreign key (school_id, subject_id) references public.subjects (school_id, id) on delete cascade
);

create table public.teacher_assignments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  academic_year_id uuid not null,
  membership_id uuid not null,
  class_id uuid not null,
  stream_id uuid,
  subject_id uuid,
  is_class_teacher boolean not null default false,
  created_at timestamptz not null default now(),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id) on delete cascade,
  foreign key (school_id, membership_id) references public.school_memberships (school_id, id) on delete cascade,
  foreign key (school_id, class_id) references public.classes (school_id, id) on delete cascade,
  foreign key (school_id, class_id, stream_id) references public.streams (school_id, class_id, id) on delete cascade,
  foreign key (school_id, subject_id) references public.subjects (school_id, id) on delete cascade
);
create unique index teacher_assignments_unique on public.teacher_assignments (
  academic_year_id, membership_id, class_id,
  coalesce(stream_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(subject_id, '00000000-0000-0000-0000-000000000000'::uuid)
);
create index teacher_assignments_membership_idx on public.teacher_assignments (school_id, membership_id);
create index terms_year_idx on public.terms (school_id, academic_year_id);
create index streams_class_idx on public.streams (school_id, class_id);

create trigger academic_years_set_updated_at before update on public.academic_years for each row execute function public.set_updated_at();
create trigger terms_set_updated_at before update on public.terms for each row execute function public.set_updated_at();
create trigger classes_set_updated_at before update on public.classes for each row execute function public.set_updated_at();

do $$
declare t text;
begin
  foreach t in array array['academic_years', 'terms', 'classes', 'streams', 'subjects', 'class_subjects'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.is_school_member(school_id))', t || '_select', t);
    execute format('create policy %I on public.%I for all to authenticated using (public.has_permission(school_id, %L)) with check (public.has_permission(school_id, %L))',
      t || '_write', t, 'academics.manage', 'academics.manage');
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.audit_row_change()', 'audit_' || t, t);
  end loop;
end $$;

alter table public.teacher_assignments enable row level security;
create policy teacher_assignments_select on public.teacher_assignments
  for select to authenticated
  using (public.has_permission(school_id, 'academics.view') or public.is_own_membership(membership_id));
create policy teacher_assignments_write on public.teacher_assignments
  for all to authenticated
  using (public.has_permission(school_id, 'academics.manage'))
  with check (public.has_permission(school_id, 'academics.manage'));
grant select, insert, update, delete on public.teacher_assignments to authenticated;
create trigger audit_teacher_assignments after insert or update or delete on public.teacher_assignments
  for each row execute function public.audit_row_change();
