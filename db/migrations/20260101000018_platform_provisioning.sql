-- ============================================================================
-- Batch 14 — Platform-owned onboarding
--
-- 1. Schools can no longer be created by whoever signs up. Only a platform
--    administrator creates a school together with its owner account
--    (platform_create_school). Self-service stays available behind the
--    system setting 'self_service_school_registration' = 'on' (default 'off').
-- 2. Subscription lifecycle: trial dates, an 'expired' status, and
--    school_access_state() so the app can show trial / grace / overdue banners.
-- ============================================================================

insert into public.system_settings (key, value) values ('self_service_school_registration', 'off')
on conflict (key) do nothing;

-- Subscription lifecycle -----------------------------------------------------
alter table public.school_subscriptions add column if not exists trial_ends_at date;

do $do$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.school_subscriptions'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) ilike '%status%' loop
    execute format('alter table public.school_subscriptions drop constraint %I', c.conname);
  end loop;
  alter table public.school_subscriptions
    add constraint school_subscriptions_status_check check (status in ('active', 'past_due', 'cancelled', 'expired'));
end $do$;

-- state: trial | active | grace | past_due | expired | cancelled | none
create or replace function public.school_access_state(p_school uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s public.school_subscriptions%rowtype; v_state text; v_days int;
begin
  if not (public.is_school_member(p_school) or public.is_platform_admin()) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select * into s from public.school_subscriptions where school_id = p_school;
  if not found then return jsonb_build_object('state', 'none'); end if;
  v_days := case when s.renews_on is null then null else (s.renews_on - current_date) end;
  v_state := case
    when s.status = 'cancelled' then 'cancelled'
    when s.status = 'expired' then 'expired'
    when s.status = 'past_due' then 'past_due'
    when s.plan_key = 'trial' and (v_days is null or v_days >= 0) then 'trial'
    when s.plan_key = 'trial' then 'expired'
    when v_days is null or v_days >= 0 then 'active'
    when v_days >= -7 then 'grace'
    else 'past_due' end;
  return jsonb_build_object('state', v_state, 'plan', s.plan_key, 'renews_on', s.renews_on, 'days_left', v_days);
end $$;

-- register_school: closed unless the platform allows self-service -------------
create or replace function public.register_school(
  p_name text, p_slug text, p_school_type text, p_registration_number text default null,
  p_email text default null, p_phone text default null, p_region text default null,
  p_district text default null, p_address text default null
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
  if coalesce((select value from public.system_settings where key = 'self_service_school_registration'), 'off') <> 'on'
     and not public.is_platform_admin() then
    raise exception 'School accounts are created by the ShuleDesk team. Please contact us to get your school set up.' using errcode = '55000';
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
  values (v_school, v_user, 'active', v_user) returning id into v_membership;
  select id into v_owner_role from public.roles where school_id = v_school and key = 'school_owner';
  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by) values (v_school, v_membership, v_owner_role, v_user);
  perform public.write_audit(v_school, 'school.registered', 'schools', v_school::text, jsonb_build_object('school_type', p_school_type));
  return v_school;
end $$;

-- platform_create_school: school + owner membership + subscription in one step ---
create or replace function public.platform_create_school(
  p_owner uuid, p_name text, p_slug text, p_school_type text,
  p_region text default null, p_district text default null, p_phone text default null, p_email text default null,
  p_plan text default 'trial', p_trial_days int default 30
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid; v_membership uuid; v_owner_role uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_days int := least(greatest(coalesce(p_trial_days, 30), 1), 365);
begin
  perform public.platform_assert_admin();
  if not exists (select 1 from auth.users where id = p_owner) then
    raise exception 'The owner account does not exist' using errcode = 'P0002';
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
  if not exists (select 1 from public.subscription_plans where key = p_plan and is_active) then
    raise exception 'Unknown plan' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.schools where slug = v_slug) then
    raise exception 'That school address (slug) is already taken' using errcode = '22023';
  end if;

  insert into public.profiles (id) values (p_owner) on conflict (id) do nothing;
  insert into public.schools (name, slug, school_type, email, phone, region, district, status, created_by)
  values (v_name, v_slug, p_school_type, nullif(btrim(p_email), ''), nullif(btrim(p_phone), ''),
          nullif(btrim(p_region), ''), nullif(btrim(p_district), ''), 'active', p_owner)
  returning id into v_school;
  insert into public.school_settings (school_id) values (v_school);
  insert into public.campuses (school_id, name, code, is_main) values (v_school, 'Main Campus', 'MAIN', true);
  perform public.create_default_roles(v_school);
  insert into public.school_memberships (school_id, user_id, status, created_by)
  values (v_school, p_owner, 'active', auth.uid()) returning id into v_membership;
  select id into v_owner_role from public.roles where school_id = v_school and key = 'school_owner';
  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by) values (v_school, v_membership, v_owner_role, auth.uid());

  insert into public.school_subscriptions (school_id, plan_key, status, renews_on, trial_ends_at, changed_by)
  values (v_school, p_plan, 'active',
          current_date + (case when p_plan = 'trial' then v_days else 30 end),
          case when p_plan = 'trial' then current_date + v_days end, auth.uid());

  perform public.write_audit(v_school, 'platform.school_created', 'schools', v_school::text,
    jsonb_build_object('plan', p_plan, 'owner', p_owner::text, 'school_type', p_school_type));
  return v_school;
end $$;

revoke all on function public.school_access_state(uuid), public.platform_create_school(uuid, text, text, text, text, text, text, text, text, int) from public;
grant execute on function public.school_access_state(uuid), public.platform_create_school(uuid, text, text, text, text, text, text, text, text, int) to authenticated;
revoke all on function public.register_school(text, text, text, text, text, text, text, text, text) from public;
grant execute on function public.register_school(text, text, text, text, text, text, text, text, text) to authenticated;
