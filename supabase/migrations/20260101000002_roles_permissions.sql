-- ============================================================================
-- BATCH 2 — ROLES AND PERMISSIONS
-- Tables: roles, permissions, role_permissions, membership_roles
-- Key protections:
--   * Composite FKs guarantee a membership and a role belong to the SAME school.
--   * Anti-escalation triggers: a caller can only grant permissions they hold,
--     only an owner can assign the School Owner role, and the last owner of a
--     school can never be removed.
--   * System roles (owner, parent, student) cannot be edited by school users.
-- ============================================================================

create table public.permissions (
  id uuid primary key default gen_random_uuid(),
  key text not null unique check (key ~ '^[a-z_]+\.[a-z_]+$'),
  module text not null,
  description text not null
);

-- Controlled reference data (not tenant data): the permission catalogue.
insert into public.permissions (key, module, description) values
  ('students.view',          'students',      'View student records'),
  ('students.create',        'students',      'Register and admit students'),
  ('students.update',        'students',      'Edit student records'),
  ('students.archive',       'students',      'Archive or change student status'),
  ('guardians.manage',       'students',      'Create and edit guardians and link them to students'),
  ('documents.view',         'students',      'View student documents'),
  ('documents.manage',       'students',      'Upload and remove student documents'),
  ('attendance.view',        'attendance',    'View attendance records'),
  ('attendance.record',      'attendance',    'Record daily attendance'),
  ('attendance.correct',     'attendance',    'Correct submitted attendance'),
  ('academics.view',         'academics',     'View academic structure and teacher assignments'),
  ('academics.manage',       'academics',     'Manage years, terms, classes, streams and subjects'),
  ('finance.view',           'finance',       'View invoices, payments and balances'),
  ('finance.manage_fees',    'finance',       'Manage fee structures, invoices and adjustments'),
  ('finance.record_payment', 'finance',       'Record payments and issue receipts'),
  ('finance.approve_refund', 'finance',       'Reverse payments and approve refunds'),
  ('finance.manage_expenses','finance',       'Record and void expenses'),
  ('results.view',           'examinations',  'View examination results'),
  ('results.enter_marks',    'examinations',  'Enter examination marks'),
  ('results.approve',        'examinations',  'Approve examination results'),
  ('staff.view',             'staff',         'View employee records'),
  ('staff.manage',           'staff',         'Manage employees and departments'),
  ('announcements.manage',   'communication', 'Publish announcements'),
  ('reports.view',           'reports',       'View reports and dashboards'),
  ('reports.export',         'reports',       'Export data to CSV'),
  ('settings.manage',        'administration','Manage school profile, settings and campuses'),
  ('members.manage',         'administration','Invite, suspend and assign roles to members'),
  ('roles.manage',           'administration','Create and edit custom roles'),
  ('audit.view',             'administration','View the school audit log');

-- ------------------------------------------------------------------- roles --
create table public.roles (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  key text not null check (key ~ '^[a-z0-9_]+$' and char_length(key) <= 60),
  name text not null check (char_length(btrim(name)) between 2 and 80),
  description text check (description is null or char_length(description) <= 300),
  is_system boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, id),
  unique (school_id, key)
);
create trigger roles_set_updated_at before update on public.roles
  for each row execute function public.set_updated_at();

create table public.role_permissions (
  school_id uuid not null,
  role_id uuid not null,
  permission_id uuid not null references public.permissions (id) on delete restrict,
  primary key (role_id, permission_id),
  foreign key (school_id, role_id) references public.roles (school_id, id) on delete cascade
);
create index role_permissions_school_idx on public.role_permissions (school_id);

create table public.membership_roles (
  school_id uuid not null,
  membership_id uuid not null,
  role_id uuid not null,
  assigned_by uuid references auth.users (id) on delete set null,
  assigned_at timestamptz not null default now(),
  primary key (membership_id, role_id),
  foreign key (school_id, membership_id) references public.school_memberships (school_id, id) on delete cascade,
  foreign key (school_id, role_id) references public.roles (school_id, id) on delete restrict
);
create index membership_roles_role_idx on public.membership_roles (school_id, role_id);

create trigger audit_roles after insert or update or delete on public.roles
  for each row execute function public.audit_row_change();
create trigger audit_membership_roles after insert or delete on public.membership_roles
  for each row execute function public.audit_row_change();
create trigger audit_role_permissions after insert or delete on public.role_permissions
  for each row execute function public.audit_row_change();

-- ----------------------------------------------------- authorization helpers --
create or replace function public.has_permission(p_school uuid, p_key text)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_school_member(p_school) and exists (
    select 1
    from public.school_memberships m
    join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
    join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
    join public.permissions p on p.id = rp.permission_id
    where m.school_id = p_school and m.user_id = auth.uid() and m.status = 'active' and p.key = p_key
  );
$$;

create or replace function public.my_permissions(p_school uuid)
returns text[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct p.key order by p.key), '{}')
  from public.school_memberships m
  join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
  join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
  join public.permissions p on p.id = rp.permission_id
  where public.is_school_member(p_school)
    and m.school_id = p_school and m.user_id = auth.uid() and m.status = 'active';
$$;

create or replace function public.my_role_keys(p_school uuid)
returns text[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct r.key order by r.key), '{}')
  from public.school_memberships m
  join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
  join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
  where public.is_school_member(p_school)
    and m.school_id = p_school and m.user_id = auth.uid() and m.status = 'active';
$$;

create or replace function public.is_system_role(p_school uuid, p_role uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select is_system from public.roles where school_id = p_school and id = p_role), true);
$$;

create or replace function public.is_own_membership(p_membership uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.school_memberships where id = p_membership and user_id = auth.uid());
$$;

-- Can the caller hand out this role? They must be able to administer members,
-- hold every permission the role carries, and be an owner to hand out ownership.
create or replace function public.can_assign_role(p_school uuid, p_role uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  v_key text;
begin
  if not public.has_permission(p_school, 'members.manage') then return false; end if;
  select key into v_key from public.roles where school_id = p_school and id = p_role;
  if v_key is null then return false; end if;
  if v_key = 'school_owner' and not ('school_owner' = any (public.my_role_keys(p_school))) then
    return false;
  end if;
  return not exists (
    select 1
    from public.role_permissions rp
    join public.permissions p on p.id = rp.permission_id
    where rp.school_id = p_school and rp.role_id = p_role
      and not (p.key = any (public.my_permissions(p_school)))
  );
end $$;

create or replace function public.would_remove_last_owner(p_school uuid, p_membership uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.membership_roles mr join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
    where mr.membership_id = p_membership and r.key = 'school_owner'
  ) and not exists (
    select 1
    from public.membership_roles mr
    join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
    join public.school_memberships m on m.id = mr.membership_id
    where mr.school_id = p_school and r.key = 'school_owner' and m.status = 'active' and m.id <> p_membership
  );
$$;

create or replace function public.can_view_profile(p_profile uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.school_memberships m
    where m.user_id = p_profile
      and (public.has_permission(m.school_id, 'members.manage') or public.has_permission(m.school_id, 'staff.view'))
  );
$$;

revoke all on function public.has_permission(uuid, text), public.my_permissions(uuid), public.my_role_keys(uuid),
  public.is_system_role(uuid, uuid), public.is_own_membership(uuid), public.can_assign_role(uuid, uuid),
  public.would_remove_last_owner(uuid, uuid), public.can_view_profile(uuid) from public;
grant execute on function public.has_permission(uuid, text), public.my_permissions(uuid), public.my_role_keys(uuid),
  public.is_system_role(uuid, uuid), public.is_own_membership(uuid), public.can_assign_role(uuid, uuid),
  public.would_remove_last_owner(uuid, uuid), public.can_view_profile(uuid) to authenticated;

-- --------------------------------------------------- anti-escalation triggers --
-- SECURITY INVOKER on purpose: current_user is the real acting role. Trusted
-- SECURITY DEFINER functions (e.g. onboarding) run as their owner and are not
-- subject to this check; API roles always are.
create or replace function public.guard_membership_role_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      if not public.can_assign_role(new.school_id, new.role_id) then
        raise exception 'You are not allowed to assign this role' using errcode = '42501';
      end if;
      new.assigned_by := auth.uid();
      return new;
    else
      if not public.can_assign_role(old.school_id, old.role_id) then
        raise exception 'You are not allowed to remove this role' using errcode = '42501';
      end if;
    end if;
  end if;
  if tg_op = 'DELETE' then
    if public.would_remove_last_owner(old.school_id, old.membership_id) then
      raise exception 'A school must always keep at least one active owner' using errcode = '23514';
    end if;
    return old;
  end if;
  return new;
end $$;
create trigger membership_roles_guard before insert or delete on public.membership_roles
  for each row execute function public.guard_membership_role_change();

create or replace function public.guard_role_permission_change()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_key text;
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      select key into v_key from public.permissions where id = new.permission_id;
      if not public.has_permission(new.school_id, v_key) then
        raise exception 'You cannot grant a permission you do not hold' using errcode = '42501';
      end if;
      return new;
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger role_permissions_guard before insert or delete on public.role_permissions
  for each row execute function public.guard_role_permission_change();

-- ---------------------------------------------------------------------- RLS --
alter table public.permissions enable row level security;
alter table public.roles enable row level security;
alter table public.role_permissions enable row level security;
alter table public.membership_roles enable row level security;

create policy permissions_select_all on public.permissions for select to authenticated using (true);

create policy roles_select_member on public.roles
  for select to authenticated using (public.is_school_member(school_id));
create policy roles_insert on public.roles
  for insert to authenticated
  with check (public.has_permission(school_id, 'roles.manage') and is_system = false and key <> 'school_owner');
create policy roles_update on public.roles
  for update to authenticated
  using (public.has_permission(school_id, 'roles.manage') and is_system = false)
  with check (public.has_permission(school_id, 'roles.manage') and is_system = false);
create policy roles_delete on public.roles
  for delete to authenticated
  using (public.has_permission(school_id, 'roles.manage') and is_system = false);

create policy role_permissions_select on public.role_permissions
  for select to authenticated using (public.is_school_member(school_id));
create policy role_permissions_insert on public.role_permissions
  for insert to authenticated
  with check (public.has_permission(school_id, 'roles.manage') and not public.is_system_role(school_id, role_id));
create policy role_permissions_delete on public.role_permissions
  for delete to authenticated
  using (public.has_permission(school_id, 'roles.manage') and not public.is_system_role(school_id, role_id));

create policy membership_roles_select on public.membership_roles
  for select to authenticated
  using (public.has_permission(school_id, 'members.manage') or public.is_own_membership(membership_id));
create policy membership_roles_insert on public.membership_roles
  for insert to authenticated with check (public.has_permission(school_id, 'members.manage'));
create policy membership_roles_delete on public.membership_roles
  for delete to authenticated using (public.has_permission(school_id, 'members.manage'));

grant select on public.permissions to authenticated;
grant select, insert, update, delete on public.roles to authenticated;
grant select, insert, delete on public.role_permissions to authenticated;
grant select, insert, delete on public.membership_roles to authenticated;

-- --------------------- write policies for Batch 1 tables, now that RBAC exists --
create policy schools_update on public.schools
  for update to authenticated
  using (public.has_permission(id, 'settings.manage'))
  with check (public.has_permission(id, 'settings.manage'));
-- Column-level grant: status, slug, created_by can never be changed by school users.
grant update (name, registration_number, email, phone, region, district, address) on public.schools to authenticated;

create policy school_settings_update on public.school_settings
  for update to authenticated
  using (public.has_permission(school_id, 'settings.manage'))
  with check (public.has_permission(school_id, 'settings.manage'));
grant update (default_language, date_format, currency, timezone, student_portal_enabled) on public.school_settings to authenticated;

create policy campuses_insert on public.campuses
  for insert to authenticated with check (public.has_permission(school_id, 'settings.manage') and is_main = false);
create policy campuses_update on public.campuses
  for update to authenticated
  using (public.has_permission(school_id, 'settings.manage'))
  with check (public.has_permission(school_id, 'settings.manage'));
-- is_main is excluded from the column-level UPDATE grant below, so it is immutable.
grant insert (school_id, name, code, address) on public.campuses to authenticated;
grant update (name, code, address, status) on public.campuses to authenticated;

create policy memberships_select_admin on public.school_memberships
  for select to authenticated using (public.has_permission(school_id, 'members.manage'));

create policy profiles_select_comembers on public.profiles
  for select to authenticated using (public.can_view_profile(id));

create policy audit_logs_select on public.audit_logs
  for select to authenticated using (school_id is not null and public.has_permission(school_id, 'audit.view'));
grant select on public.audit_logs to authenticated;
