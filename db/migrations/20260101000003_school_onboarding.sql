-- ============================================================================
-- BATCH 3 — SCHOOL ONBOARDING AND AUTHORIZATION
-- * platform_admins: separate platform-level authorization. No API role can
--   read or write it; rows are created only by an operator script using the
--   database owner / service role. There is NO school role that implies it.
-- * register_school(): one atomic transaction (a single function call).
-- * add_school_member(), set_membership_status(): controlled member admin.
-- * platform_set_school_status(): suspension / reactivation by platform admins.
-- ============================================================================

create table public.platform_admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  note text,
  created_at timestamptz not null default now()
);
alter table public.platform_admins enable row level security;
alter table public.platform_admins force row level security;
-- No policies and no grants: unreachable from API roles by design.

create or replace function public.is_platform_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_admins where user_id = auth.uid());
$$;
revoke all on function public.is_platform_admin() from public;
grant execute on function public.is_platform_admin() to authenticated;

-- ------------------------------------------------------ default role catalogue --
create or replace function public.create_default_roles(p_school uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_role uuid;
begin
  for t in
    select * from (values
      ('school_owner', 'School Owner', 'Full control of the school account.', true, array['*']),
      ('headmaster', 'Headmaster / Headmistress', 'Runs the school day to day. Cannot change roles or school settings.', false, array[
        'students.view','students.create','students.update','students.archive','guardians.manage','documents.view','documents.manage',
        'attendance.view','attendance.record','attendance.correct','academics.view','academics.manage','finance.view',
        'finance.approve_refund','results.view','results.approve','staff.view','staff.manage','announcements.manage',
        'reports.view','reports.export','members.manage','audit.view']),
      ('school_admin', 'School Administrator', 'Administration of students, staff and school records.', false, array[
        'students.view','students.create','students.update','students.archive','guardians.manage','documents.view','documents.manage',
        'attendance.view','attendance.record','academics.view','academics.manage','staff.view','staff.manage',
        'announcements.manage','reports.view','settings.manage','members.manage']),
      ('academic_officer', 'Academic Officer', 'Academic structure, results and attendance oversight.', false, array[
        'students.view','attendance.view','attendance.correct','academics.view','academics.manage','results.view',
        'results.enter_marks','results.approve','announcements.manage','reports.view']),
      ('teacher', 'Teacher', 'Records attendance and marks for assigned classes.', false, array[
        'students.view','attendance.view','attendance.record','academics.view','results.view','results.enter_marks']),
      ('accountant', 'Accountant / Bursar', 'Fees, payments, receipts and expenses.', false, array[
        'students.view','finance.view','finance.manage_fees','finance.record_payment','finance.manage_expenses',
        'reports.view','reports.export']),
      ('receptionist', 'Receptionist', 'Front desk: registers students and guardians.', false, array[
        'students.view','students.create','guardians.manage','attendance.view']),
      ('parent', 'Parent / Guardian', 'Portal access to linked children only (via guardian link, not permissions).', true, array[]::text[]),
      ('student', 'Student', 'Portal access to own record only (via student link, not permissions).', true, array[]::text[])
    ) as x(key, name, description, is_system, perms)
  loop
    insert into public.roles (school_id, key, name, description, is_system)
    values (p_school, t.key, t.name, t.description, t.is_system)
    returning id into v_role;

    insert into public.role_permissions (school_id, role_id, permission_id)
    select p_school, v_role, p.id
    from public.permissions p
    where '*' = any (t.perms) or p.key = any (t.perms);
  end loop;
end $$;
revoke all on function public.create_default_roles(uuid) from public;
-- Intentionally not granted to API roles.

-- ----------------------------------------------------------- register_school --
create or replace function public.register_school(
  p_name text,
  p_slug text,
  p_school_type text,
  p_registration_number text default null,
  p_email text default null,
  p_phone text default null,
  p_region text default null,
  p_district text default null,
  p_address text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_school uuid;
  v_membership uuid;
  v_owner_role uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_slug text := lower(btrim(coalesce(p_slug, '')));
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if not exists (select 1 from auth.users where id = v_user) then
    raise exception 'Unknown user' using errcode = '28000';
  end if;
  if char_length(v_name) < 2 or char_length(v_name) > 200 then
    raise exception 'School name must be 2 to 200 characters' using errcode = '22023';
  end if;
  if v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or char_length(v_slug) not between 3 and 60 then
    raise exception 'School address (slug) must be 3-60 lowercase letters, numbers and hyphens' using errcode = '22023';
  end if;
  if p_school_type not in ('primary', 'secondary', 'combined') then
    raise exception 'Invalid school type' using errcode = '22023';
  end if;
  -- Abuse guard: a user may register a limited number of schools.
  if (select count(*) from public.schools where created_by = v_user) >= 5 then
    raise exception 'School registration limit reached for this account' using errcode = '54000';
  end if;

  insert into public.profiles (id) values (v_user) on conflict (id) do nothing;

  insert into public.schools (name, slug, school_type, registration_number, email, phone, region, district, address, status, created_by)
  values (v_name, v_slug, p_school_type, nullif(btrim(p_registration_number), ''), nullif(btrim(p_email), ''),
          nullif(btrim(p_phone), ''), nullif(btrim(p_region), ''), nullif(btrim(p_district), ''), nullif(btrim(p_address), ''),
          'active', v_user)
  returning id into v_school;

  insert into public.school_settings (school_id) values (v_school);
  insert into public.campuses (school_id, name, code, is_main) values (v_school, 'Main Campus', 'MAIN', true);

  perform public.create_default_roles(v_school);

  insert into public.school_memberships (school_id, user_id, status, created_by)
  values (v_school, v_user, 'active', v_user)
  returning id into v_membership;

  select id into v_owner_role from public.roles where school_id = v_school and key = 'school_owner';
  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by)
  values (v_school, v_membership, v_owner_role, v_user);

  perform public.write_audit(v_school, 'school.registered', 'schools', v_school::text, jsonb_build_object('school_type', p_school_type));
  return v_school;
end $$;

-- ------------------------------------------------------------ member admin --
create or replace function public.add_school_member(p_school uuid, p_email text, p_role_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_target uuid;
  v_membership uuid;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if not public.has_permission(p_school, 'members.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if not public.can_assign_role(p_school, p_role_id) then
    raise exception 'You are not allowed to assign this role' using errcode = '42501';
  end if;
  select id into v_target from auth.users where lower(email) = lower(btrim(p_email));
  if v_target is null then
    raise exception 'No account exists for that email. Ask the person to create an account first.' using errcode = 'P0002';
  end if;

  select id into v_membership from public.school_memberships where school_id = p_school and user_id = v_target;
  if v_membership is null then
    insert into public.school_memberships (school_id, user_id, status, created_by)
    values (p_school, v_target, 'active', auth.uid()) returning id into v_membership;
  elsif (select status from public.school_memberships where id = v_membership) = 'removed' then
    update public.school_memberships set status = 'active' where id = v_membership;
  end if;

  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by)
  values (p_school, v_membership, p_role_id, auth.uid())
  on conflict do nothing;
  return v_membership;
end $$;

create or replace function public.set_membership_status(p_membership uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
  v_user uuid;
begin
  if p_status not in ('active', 'suspended', 'removed') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  select school_id, user_id into v_school, v_user from public.school_memberships where id = p_membership;
  if v_school is null or not public.has_permission(v_school, 'members.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if v_user = auth.uid() then
    raise exception 'You cannot change your own membership' using errcode = '42501';
  end if;
  if exists (
    select 1 from public.membership_roles mr join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
    where mr.membership_id = p_membership and r.key = 'school_owner'
  ) and not ('school_owner' = any (public.my_role_keys(v_school))) then
    raise exception 'Only an owner can change another owner' using errcode = '42501';
  end if;
  if p_status <> 'active' and public.would_remove_last_owner(v_school, p_membership) then
    raise exception 'A school must always keep at least one active owner' using errcode = '23514';
  end if;
  update public.school_memberships set status = p_status where id = p_membership;
end $$;

-- ------------------------------------------------------- platform operations --
create or replace function public.platform_set_school_status(p_school uuid, p_status text, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  if p_status not in ('active', 'suspended', 'closed') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  update public.schools set status = p_status where id = p_school;
  if not found then raise exception 'School not found' using errcode = 'P0002'; end if;
  perform public.write_audit(p_school, 'platform.school_status_changed', 'schools', p_school::text,
    jsonb_build_object('new_status', p_status, 'reason', left(btrim(p_reason), 300)));
end $$;

-- Operational metadata only: NO student, guardian or financial records.
create or replace function public.platform_list_schools()
returns table (id uuid, name text, slug text, school_type text, status text, region text, created_at timestamptz, member_count bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  return query
    select s.id, s.name, s.slug, s.school_type, s.status, s.region, s.created_at,
           (select count(*) from public.school_memberships m where m.school_id = s.id and m.status = 'active')
    from public.schools s order by s.created_at desc;
end $$;

-- Lists the caller's own schools INCLUDING suspended ones, so the UI can explain
-- why access is blocked. Returns nothing about other people's schools.
create or replace function public.my_schools()
returns table (school_id uuid, name text, slug text, school_type text, school_status text, membership_id uuid, membership_status text)
language sql stable security definer set search_path = '' as $$
  select s.id, s.name, s.slug, s.school_type, s.status, m.id, m.status
  from public.school_memberships m
  join public.schools s on s.id = m.school_id
  where m.user_id = auth.uid() and m.status <> 'removed'
  order by s.name;
$$;

revoke all on function public.register_school(text, text, text, text, text, text, text, text, text),
  public.add_school_member(uuid, text, uuid), public.set_membership_status(uuid, text),
  public.platform_set_school_status(uuid, text, text), public.platform_list_schools(), public.my_schools() from public;
grant execute on function public.register_school(text, text, text, text, text, text, text, text, text),
  public.add_school_member(uuid, text, uuid), public.set_membership_status(uuid, text),
  public.platform_set_school_status(uuid, text, text), public.platform_list_schools(), public.my_schools() to authenticated;
