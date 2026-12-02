-- ============================================================================
-- Batch B (docs/SECURITY-ROLLOUT.md) — school profile, settings, campuses.
-- Every multi-field write becomes a SECURITY DEFINER function that checks
-- settings.manage itself and audits via the row-change triggers (which already
-- exist on schools, school_settings and campuses). The application no longer
-- issues raw UPDATE/INSERT against these tables, so nothing depends on the
-- table owner bypassing RLS.
-- ============================================================================

create or replace function public.update_school_profile(
  p_school uuid,
  p_name text,
  p_registration_number text default null,
  p_email text default null,
  p_phone text default null,
  p_region text default null,
  p_district text default null,
  p_address text default null
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(p_school, 'settings.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_name is null or char_length(btrim(p_name)) < 2 or char_length(btrim(p_name)) > 200 then
    raise exception 'School name must be 2-200 characters' using errcode = '22023';
  end if;
  update public.schools
     set name = btrim(p_name),
         registration_number = nullif(btrim(coalesce(p_registration_number, '')), ''),
         email = nullif(btrim(coalesce(p_email, '')), ''),
         phone = nullif(btrim(coalesce(p_phone, '')), ''),
         region = nullif(btrim(coalesce(p_region, '')), ''),
         district = nullif(btrim(coalesce(p_district, '')), ''),
         address = nullif(btrim(coalesce(p_address, '')), '')
   where id = p_school;
  if not found then
    raise exception 'School not found' using errcode = 'P0002';
  end if;
end $$;

create or replace function public.update_school_settings(
  p_school uuid,
  p_default_language text,
  p_date_format text,
  p_admission_number_prefix text,
  p_student_portal_enabled boolean
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(p_school, 'settings.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_default_language not in ('en', 'sw') then
    raise exception 'Language must be en or sw' using errcode = '22023';
  end if;
  if p_date_format not in ('dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd', 'd MMM yyyy') then
    raise exception 'Invalid date format' using errcode = '22023';
  end if;
  if p_admission_number_prefix is null or p_admission_number_prefix !~ '^[A-Z0-9]{2,8}$' then
    raise exception 'Admission number prefix must be 2-8 upper-case letters or digits' using errcode = '22023';
  end if;
  if p_student_portal_enabled is null then
    raise exception 'student_portal_enabled must be true or false' using errcode = '22023';
  end if;
  update public.school_settings
     set default_language = p_default_language,
         date_format = p_date_format,
         admission_number_prefix = p_admission_number_prefix,
         student_portal_enabled = p_student_portal_enabled
   where school_id = p_school;
  if not found then
    raise exception 'School settings not found' using errcode = 'P0002';
  end if;
end $$;

create or replace function public.add_campus(
  p_school uuid,
  p_name text,
  p_code text default null,
  p_address text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if not public.has_permission(p_school, 'settings.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_name is null or char_length(btrim(p_name)) < 2 or char_length(btrim(p_name)) > 120 then
    raise exception 'Campus name must be 2-120 characters' using errcode = '22023';
  end if;
  if p_code is not null and char_length(btrim(p_code)) > 20 then
    raise exception 'Campus code must be at most 20 characters' using errcode = '22023';
  end if;
  if p_address is not null and char_length(btrim(p_address)) > 300 then
    raise exception 'Campus address must be at most 300 characters' using errcode = '22023';
  end if;
  -- is_main is always false here: the main campus is created by onboarding, and the
  -- campuses_one_main_per_school unique index guarantees one main campus per school.
  insert into public.campuses (school_id, name, code, address, is_main)
  values (p_school, btrim(p_name), nullif(btrim(coalesce(p_code, '')), ''), nullif(btrim(coalesce(p_address, '')), ''), false)
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.update_school_profile(uuid, text, text, text, text, text, text, text) from public;
revoke all on function public.update_school_settings(uuid, text, text, text, boolean) from public;
revoke all on function public.add_campus(uuid, text, text, text) from public;
grant execute on function public.update_school_profile(uuid, text, text, text, text, text, text, text) to authenticated;
grant execute on function public.update_school_settings(uuid, text, text, text, boolean) to authenticated;
grant execute on function public.add_campus(uuid, text, text, text) to authenticated;
