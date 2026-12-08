-- Section 6, finding S6-10.
--
-- MEASURED: two staff members open the same student's edit form. A corrects the address and saves;
-- B, whose form was loaded before A's save, corrects a misspelt surname and saves. The address is
-- gone. `update_student()` writes every column from the submitted form, so the second save
-- overwrites fields its form never touched.
--
-- The fix is optimistic concurrency at the database boundary rather than a warning in the UI: the
-- caller states which version of the row its form was loaded from, and the update only applies if
-- the row is still at that version. A stale save is refused with 40001 (serialization_failure),
-- which the action layer turns into "someone else changed this, reload" — never a silent merge,
-- because merging two humans' edits by column is a guess about intent.
--
-- `updated_at` is the version. `students_set_updated_at` already advances it on every write, so no
-- new column and no backfill. A NULL expected version keeps the old behaviour for callers that do
-- not render a form (the RPC is also used by status changes), and that is deliberate: refusing
-- those would break callers that never had a stale-read problem.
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
  v_current timestamptz;
  v_updated timestamptz;
begin
  select school_id, updated_at into v_school, v_current
    from public.students where id = p_student;
  if v_school is null then raise exception 'Permission denied' using errcode = '42501'; end if;
  if not public.has_permission(v_school, 'students.update') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_gender not in ('female', 'male') then raise exception 'Invalid gender' using errcode = '22023'; end if;

  -- Optimistic check and write in one statement: the WHERE clause carries the version, so two
  -- concurrent saves cannot both pass it. Checking first and updating second would reintroduce
  -- exactly the window this is meant to close.
  update public.students
     set first_name = btrim(p_first_name), middle_name = nullif(btrim(coalesce(p_middle_name, '')), ''),
         last_name = btrim(p_last_name), gender = p_gender, date_of_birth = p_date_of_birth,
         nationality = nullif(btrim(coalesce(p_nationality, '')), ''),
         address = nullif(btrim(coalesce(p_address, '')), ''),
         previous_school = nullif(btrim(coalesce(p_previous_school, '')), '')
   where id = p_student
     and (p_expected_updated_at is null or updated_at = p_expected_updated_at)
  returning updated_at into v_updated;

  if v_updated is null then
    -- Either the row vanished under us or someone saved in between. Both mean: do not overwrite.
    raise exception 'Student was changed by someone else; reload and try again'
      using errcode = '40001';
  end if;

  return v_updated;
end $function$;

revoke all on function public.update_student(uuid,text,text,text,text,date,text,text,text,timestamptz) from public;
grant execute on function public.update_student(uuid,text,text,text,text,date,text,text,text,timestamptz) to authenticated;

-- The 9-argument signature is superseded. Dropping it is safe only because nothing is granted on it
-- after this point; the ACL block above is the one that survives.
drop function if exists public.update_student(uuid,text,text,text,text,date,text,text,text);
