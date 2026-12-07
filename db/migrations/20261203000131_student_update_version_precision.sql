-- Section 6, finding S6-10 — follow-up correction of my own fix.
--
-- The optimistic-concurrency check compared `updated_at = p_expected_updated_at` exactly.
-- `timestamptz` carries MICROSECONDS; a JavaScript `Date` carries milliseconds. Every client that
-- round-trips the version through a Date — which is what the edit form does when it renders the
-- value, and what the test did — therefore sends a value that can never equal the stored one, and
-- every save is refused as stale.
--
-- MEASURED: the first version of the test failed with 'Student was changed by someone else' on the
-- very first save, with no concurrent writer at all.
--
-- The version is now compared at millisecond precision on both sides. That is the coarsest
-- precision both the database and the client can represent exactly, so the comparison is stable
-- without weakening it: two saves within the same millisecond still serialise on the row lock the
-- UPDATE takes, and `updated_at` is advanced by a trigger on every write.
create or replace function public.update_student(
  p_student uuid,
  p_first_name text,
  p_middle_name text,
  p_last_name text,
  p_gender text,
  p_date_of_birth date,
  p_nationality text default null,
  p_address text default null,
  p_previous_school text default null,
  p_expected_updated_at timestamptz default null
)
returns timestamptz
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_school uuid;
  v_updated timestamptz;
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
   where id = p_student
     and (
       p_expected_updated_at is null
       or date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', p_expected_updated_at)
     )
  returning updated_at into v_updated;

  if v_updated is null then
    raise exception 'Student was changed by someone else; reload and try again'
      using errcode = '40001';
  end if;

  return v_updated;
end $function$;

revoke all on function public.update_student(uuid,text,text,text,text,date,text,text,text,timestamptz) from public;
grant execute on function public.update_student(uuid,text,text,text,text,date,text,text,text,timestamptz) to authenticated;
