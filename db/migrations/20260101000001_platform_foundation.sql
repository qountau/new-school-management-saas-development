-- ============================================================================
-- BATCH 1 — PLATFORM FOUNDATION
-- Tables: schools, profiles, school_memberships, school_settings, campuses,
--         audit_logs
-- Security model:
--   * RLS enabled on every table. Default privileges are REVOKED so that no
--     table is ever reachable by accident; every grant below is explicit.
--   * Batch 1 only grants membership-based SELECT. Write policies and the
--     audit-log read policy arrive in Batch 2 once permissions exist.
-- ============================================================================

alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

create or replace function public.set_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------------- schools --
create table public.schools (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 200),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) between 3 and 60),
  school_type text not null check (school_type in ('primary', 'secondary', 'combined')),
  registration_number text check (registration_number is null or char_length(registration_number) <= 60),
  email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone text check (phone is null or char_length(phone) <= 30),
  country_code char(2) not null default 'TZ',
  region text check (region is null or char_length(region) <= 100),
  district text check (district is null or char_length(district) <= 100),
  address text check (address is null or char_length(address) <= 300),
  status text not null default 'active' check (status in ('pending', 'active', 'suspended', 'closed')),
  created_by uuid references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index schools_status_idx on public.schools (status);
create trigger schools_set_updated_at before update on public.schools
  for each row execute function public.set_updated_at();

-- --------------------------------------------------------------- profiles --
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text not null default '' check (char_length(full_name) <= 200),
  phone text check (phone is null or char_length(phone) <= 30),
  preferred_language text not null default 'en' check (preferred_language in ('en', 'sw')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger profiles_set_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, left(coalesce(new.raw_user_meta_data ->> 'full_name', ''), 200))
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ------------------------------------------------------ school_memberships --
create table public.school_memberships (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete restrict,
  user_id uuid not null references auth.users (id) on delete restrict,
  status text not null default 'active' check (status in ('active', 'suspended', 'removed')),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, user_id),
  unique (school_id, id) -- target for tenant-safe composite foreign keys
);
create index school_memberships_user_idx on public.school_memberships (user_id, status);
create index school_memberships_school_status_idx on public.school_memberships (school_id, status);
create trigger school_memberships_set_updated_at before update on public.school_memberships
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------- school_settings --
create table public.school_settings (
  school_id uuid primary key references public.schools (id) on delete cascade,
  default_language text not null default 'en' check (default_language in ('en', 'sw')),
  date_format text not null default 'dd/MM/yyyy' check (date_format in ('dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd', 'd MMM yyyy')),
  currency char(3) not null default 'TZS' check (currency ~ '^[A-Z]{3}$'),
  timezone text not null default 'Africa/Dar_es_Salaam',
  student_portal_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger school_settings_set_updated_at before update on public.school_settings
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------- campuses --
create table public.campuses (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  code text check (code is null or char_length(code) <= 20),
  address text check (address is null or char_length(address) <= 300),
  is_main boolean not null default false,
  status text not null default 'active' check (status in ('active', 'inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, id)
);
create unique index campuses_one_main_per_school on public.campuses (school_id) where is_main;
create unique index campuses_name_per_school on public.campuses (school_id, lower(name));
create trigger campuses_set_updated_at before update on public.campuses
  for each row execute function public.set_updated_at();

-- --------------------------------------------------------------- audit_logs --
create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  school_id uuid references public.schools (id) on delete restrict,
  actor_user_id uuid references auth.users (id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_school_created_idx on public.audit_logs (school_id, created_at desc);
create index audit_logs_actor_idx on public.audit_logs (actor_user_id);

create or replace function public.audit_logs_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'audit_logs is append-only' using errcode = '42501';
end $$;
create trigger audit_logs_no_update before update or delete on public.audit_logs
  for each row execute function public.audit_logs_immutable();

-- Append an audit event. Not executable by API roles: only trusted
-- SECURITY DEFINER functions and triggers call it. Actor comes from auth.uid().
create or replace function public.write_audit(
  p_school uuid, p_action text, p_entity_type text, p_entity_id text, p_metadata jsonb default '{}'::jsonb
) returns void language sql security definer set search_path = '' as $$
  insert into public.audit_logs (school_id, actor_user_id, action, entity_type, entity_id, metadata)
  values (p_school, auth.uid(), p_action, p_entity_type, p_entity_id, coalesce(p_metadata, '{}'::jsonb));
$$;

-- Generic row-change audit trigger. Records WHICH columns changed, never the
-- values, so personal data and amounts do not leak into the audit trail.
create or replace function public.audit_row_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  r jsonb;
  sid uuid;
  changed text[];
begin
  if tg_op = 'DELETE' then r := to_jsonb(old); else r := to_jsonb(new); end if;
  sid := case when tg_table_name = 'schools' then (r ->> 'id')::uuid else (r ->> 'school_id')::uuid end;
  if tg_op = 'UPDATE' then
    select coalesce(array_agg(n.key order by n.key), '{}') into changed
    from jsonb_each(to_jsonb(new)) n
    where n.value is distinct from (to_jsonb(old) -> n.key) and n.key <> 'updated_at';
    if coalesce(array_length(changed, 1), 0) = 0 then return null; end if;
  end if;
  insert into public.audit_logs (school_id, actor_user_id, action, entity_type, entity_id, metadata)
  values (
    sid, auth.uid(), lower(tg_op), tg_table_name, coalesce(r ->> 'id', r ->> 'school_id'),
    case when tg_op = 'UPDATE' then jsonb_build_object('changed_columns', to_jsonb(changed)) else '{}'::jsonb end
  );
  return null;
end $$;

create trigger audit_schools after insert or update or delete on public.schools
  for each row execute function public.audit_row_change();
create trigger audit_school_memberships after insert or update or delete on public.school_memberships
  for each row execute function public.audit_row_change();
create trigger audit_school_settings after insert or update or delete on public.school_settings
  for each row execute function public.audit_row_change();
create trigger audit_campuses after insert or update or delete on public.campuses
  for each row execute function public.audit_row_change();

-- ------------------------------------------------- school-access helper (RLS) --
-- True only when the caller has an ACTIVE membership in an ACTIVE school.
-- SECURITY DEFINER so it can read memberships without recursive RLS.
create or replace function public.is_school_member(p_school uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.school_memberships m
    join public.schools s on s.id = m.school_id
    where m.school_id = p_school
      and m.user_id = auth.uid()
      and m.status = 'active'
      and s.status = 'active'
  );
$$;
revoke all on function public.is_school_member(uuid) from public;
grant execute on function public.is_school_member(uuid) to authenticated;

-- ---------------------------------------------------------------------- RLS --
alter table public.schools enable row level security;
alter table public.profiles enable row level security;
alter table public.school_memberships enable row level security;
alter table public.school_settings enable row level security;
alter table public.campuses enable row level security;
alter table public.audit_logs enable row level security;
alter table public.schools force row level security;
alter table public.audit_logs force row level security;

create policy schools_select_member on public.schools
  for select to authenticated using (public.is_school_member(id));

create policy profiles_select_own on public.profiles
  for select to authenticated using (id = auth.uid());
create policy profiles_update_own on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

create policy memberships_select_own on public.school_memberships
  for select to authenticated using (user_id = auth.uid());

create policy school_settings_select_member on public.school_settings
  for select to authenticated using (public.is_school_member(school_id));

create policy campuses_select_member on public.campuses
  for select to authenticated using (public.is_school_member(school_id));

-- audit_logs: RLS enabled and deliberately NO policy and NO grant yet.

grant select on public.schools, public.school_memberships, public.school_settings, public.campuses to authenticated;
grant select on public.profiles to authenticated;
grant update (full_name, phone, preferred_language) on public.profiles to authenticated;
