-- ============================================================================
-- Section 6, cycle 10 — a pupil who left stayed "enrolled", and their past register
--                        became uncorrectable
--
-- MEASURED before this migration, through the app's own paths as an `authenticated`
-- member:
--
--  * Withdrawal is `set_student_status(id,'withdrawn')` (what `changeStatusAction`
--    calls). Afterwards `students.status` was 'withdrawn' but the enrolment row was
--    still `status='enrolled', ended_on=null`. The dashboard's "Enrolled students"
--    card and the "Enrolment by class" chart both filter on that column, so a pupil
--    who had left was still counted as enrolled — the card and chart agreed with
--    each other and both disagreed with the register. (S6-15)
--  * `attendance_record_matches_enrolment()` (migration 133, cycle 8) judges
--    eligibility from the *current* state only. So once a pupil withdrew, correcting
--    a mark on a register dated BEFORE they left was refused with 22023, and a
--    legitimate backfill of a missed day was impossible. Attendance is a historical
--    fact; leaving the school must not make yesterday's register un-editable. (S6-14)
--
-- The rule, stated once: eligibility for a register dated D is evaluated as of D.
-- A pupil belongs to a register when their enrolment covers D (enrolled_on <= D and
-- ended_on is null or >= D) and the student had not already left before D. That is
-- true both for a pupil who is still enrolled (the common case) and for one who has
-- since left (the correction case). A pupil whose enrolment began AFTER D still
-- cannot be marked on D — that is the cycle-8 guard, preserved.
--
-- Deliberately not changed: `students.status` semantics, the duplicate-register
-- index, the insert-only marks rule, and the requirement that a mark's class match
-- the session's class.
-- ============================================================================

-- ------------------------------------------------ 1. leave closes the placement --
-- Supersedes the two-argument body from migration 20261129000003. The permission
-- check is unchanged; the only addition is that a departure also closes the open
-- enrolment, because every "currently enrolled" count in the product reads it.
create or replace function public.set_student_status(p_student uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_school uuid;
begin
  if p_status not in ('active', 'suspended', 'transferred', 'graduated', 'withdrawn', 'archived') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  select school_id into v_school from public.students where id = p_student;
  if v_school is null then raise exception 'Changing a student status requires students.archive' using errcode = '42501'; end if;
  if not public.has_permission(v_school, 'students.archive') then
    raise exception 'Changing a student status requires students.archive' using errcode = '42501';
  end if;

  update public.students set status = p_status where id = p_student;

  -- A pupil who is no longer at the school is no longer enrolled. `ended_on` is the
  -- date the placement stops counting; it is set to today, which keeps every earlier
  -- register valid under the as-of rule below.
  if p_status in ('transferred', 'graduated', 'withdrawn', 'archived') then
    update public.student_enrollments
       set status = case when p_status = 'graduated' then 'completed' else 'left' end,
           ended_on = coalesce(ended_on, current_date)
     where school_id = v_school and student_id = p_student and status = 'enrolled';
  end if;
end $$;

revoke all on function public.set_student_status(uuid, text) from public, anon;
grant execute on function public.set_student_status(uuid, text) to authenticated;

-- ------------------------------------ 2. eligibility is evaluated as of the date --
create or replace function public.attendance_record_matches_enrolment(
  p_school uuid, p_session uuid, p_student uuid
) returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.attendance_sessions s
    join public.student_enrollments e
      on e.school_id = s.school_id
     and e.class_id = s.class_id
     and e.student_id = p_student
    join public.academic_years y
      on y.school_id = e.school_id
     and y.id = e.academic_year_id
     and y.is_current
    join public.students st
      on st.school_id = e.school_id
     and st.id = e.student_id
    where s.school_id = p_school
      and s.id = p_session
      -- the placement covers the register's date
      and e.enrolled_on <= s.attendance_date
      and (e.ended_on is null or e.ended_on >= s.attendance_date)
      -- and the pupil had not already left before it
      and (
        e.status = 'enrolled'
        or (e.status in ('left', 'completed') and e.ended_on is not null and e.ended_on >= s.attendance_date)
      )
      and (
        st.status = 'active'
        or (st.status in ('withdrawn', 'transferred', 'graduated', 'archived')
            and e.ended_on is not null and e.ended_on >= s.attendance_date)
      )
  )
$$;

revoke all on function public.attendance_record_matches_enrolment(uuid, uuid, uuid) from public, anon;
grant execute on function public.attendance_record_matches_enrolment(uuid, uuid, uuid) to authenticated;
