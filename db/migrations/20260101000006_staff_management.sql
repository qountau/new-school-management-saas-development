-- ============================================================================
-- BATCH 6 — STAFF MANAGEMENT
-- Tables: departments, employees, staff_assignments
-- Employee records are visible to staff.view and editable with staff.manage.
-- An employee may optionally be linked to a login membership.
-- ============================================================================

create table public.departments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 100),
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create unique index departments_name_per_school on public.departments (school_id, lower(name));

create table public.employees (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete restrict,
  membership_id uuid,
  department_id uuid,
  employee_number text not null check (char_length(btrim(employee_number)) between 1 and 40),
  full_name text not null check (char_length(btrim(full_name)) between 2 and 160),
  job_title text not null check (char_length(btrim(job_title)) between 2 and 100),
  employment_type text not null default 'permanent' check (employment_type in ('permanent', 'contract', 'part_time', 'volunteer')),
  phone text check (phone is null or char_length(phone) <= 30),
  email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  hired_on date,
  status text not null default 'active' check (status in ('active', 'on_leave', 'terminated')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (school_id, membership_id) references public.school_memberships (school_id, id),
  foreign key (school_id, department_id) references public.departments (school_id, id),
  unique (school_id, id),
  unique (school_id, employee_number)
);
create unique index employees_membership_unique on public.employees (membership_id) where membership_id is not null;
create index employees_school_status_idx on public.employees (school_id, status);
create trigger employees_set_updated_at before update on public.employees for each row execute function public.set_updated_at();

create table public.staff_assignments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  employee_id uuid not null,
  campus_id uuid not null,
  position text not null check (char_length(btrim(position)) between 2 and 100),
  starts_on date not null default current_date,
  ends_on date,
  created_at timestamptz not null default now(),
  check (ends_on is null or ends_on >= starts_on),
  foreign key (school_id, employee_id) references public.employees (school_id, id) on delete cascade,
  foreign key (school_id, campus_id) references public.campuses (school_id, id)
);
create index staff_assignments_employee_idx on public.staff_assignments (school_id, employee_id);

alter table public.departments enable row level security;
alter table public.employees enable row level security;
alter table public.staff_assignments enable row level security;

do $$
declare t text;
begin
  foreach t in array array['departments', 'employees', 'staff_assignments'] loop
    execute format('create policy %I on public.%I for select to authenticated using (public.has_permission(school_id, %L))', t || '_select', t, 'staff.view');
    execute format('create policy %I on public.%I for all to authenticated using (public.has_permission(school_id, %L)) with check (public.has_permission(school_id, %L))',
      t || '_write', t, 'staff.manage', 'staff.manage');
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.audit_row_change()', 'audit_' || t, t);
  end loop;
end $$;
