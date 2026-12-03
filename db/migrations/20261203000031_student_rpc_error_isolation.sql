-- Forward-only migration 75: avoid revealing foreign student existence.

CREATE OR REPLACE FUNCTION public.set_student_status(p_student uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_school uuid;
begin
  if p_status not in ('active', 'suspended', 'transferred', 'graduated', 'withdrawn', 'archived') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  select school_id into v_school from public.students where id = p_student;
  if v_school is null then raise exception 'Changing a student status requires students.archive' using errcode = '42501'; end if;
  -- The students_guard trigger normally enforces this for direct writes; this
  -- function runs as owner, so it must enforce it itself.
  if not public.has_permission(v_school, 'students.archive') then
    raise exception 'Changing a student status requires students.archive' using errcode = '42501';
  end if;
  update public.students set status = p_status where id = p_student;
end $function$
;

CREATE OR REPLACE FUNCTION public.update_student(p_student uuid, p_first_name text, p_middle_name text, p_last_name text, p_gender text, p_date_of_birth date, p_nationality text DEFAULT NULL::text, p_address text DEFAULT NULL::text, p_previous_school text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_school uuid;
begin
  select school_id into v_school from public.students where id = p_student;
  if v_school is null then raise exception 'Permission denied' using errcode = '42501'; end if;
  if not public.has_permission(v_school, 'students.update') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_gender not in ('female', 'male') then raise exception 'Invalid gender' using errcode = '22023'; end if;
  update public.students
     set first_name = btrim(p_first_name), middle_name = nullif(btrim(coalesce(p_middle_name, '')), ''),
         last_name = btrim(p_last_name), gender = p_gender, date_of_birth = p_date_of_birth,
         nationality = nullif(btrim(coalesce(p_nationality, '')), ''),
         address = nullif(btrim(coalesce(p_address, '')), ''),
         previous_school = nullif(btrim(coalesce(p_previous_school, '')), '')
   where id = p_student;
end $function$
;
