-- ============================================================================
-- Section 6, cycle 8 — an attendance mark must belong to the register's class
--
-- Before this migration the only thing tying a mark to the right class was the
-- read query in `src/dal/attendance.ts`: the register page listed the students
-- enrolled in that class, so the form could only post those ids. Nothing in the
-- schema said so, and a measured probe (Section 6, S6-12) showed the database
-- happily accepting a mark for a student enrolled in Form One into the Form Two
-- register. That is reachable without malice: the register page is built from a
-- snapshot, and if an enrolment changes between the teacher opening the page and
-- submitting it, `saveAttendance` writes a row for a student who is no longer in
-- that class. The mark then counts towards a class the student is not in, which
-- is exactly the "contradictory pages about the same student" failure.
--
-- The rule: a mark's session class must match an enrolment for that student in
-- that class, in the session's academic year (the current year, which is what
-- every caller already uses), and the student must still be enrolled and active.
--
-- Deliberately *not* constrained: the date. Session dates carry no year of their
-- own, and the register is by definition taken on a day inside the current year,
-- so adding a date window would reject legitimate Saturday/Sunday catch-up
-- registers and any legitimate backdated marking. The class, year and status are
-- the invariants that can be wrong.
-- ============================================================================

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
     and e.status = 'enrolled'
    join public.academic_years y
      on y.school_id = e.school_id
     and y.id = e.academic_year_id
     and y.is_current
    join public.students st
      on st.school_id = e.school_id
     and st.id = e.student_id
     and st.status = 'active'
    where s.school_id = p_school
      and s.id = p_session
  )
$$;

-- A new function is created with EXECUTE granted to PUBLIC by default, which would let `anon`
-- reach a SECURITY DEFINER body. Section 1's R10-01 check forbids that, so the grant is narrowed to
-- the role that actually evaluates the policy.
revoke all on function public.attendance_record_matches_enrolment(uuid, uuid, uuid) from public, anon;
grant execute on function public.attendance_record_matches_enrolment(uuid, uuid, uuid) to authenticated;

drop policy attendance_records_insert on public.attendance_records;
create policy attendance_records_insert on public.attendance_records for insert to authenticated
  with check (
    public.has_permission(school_id, 'attendance.record')
    and marked_by = auth.uid()
    and public.attendance_record_matches_enrolment(school_id, session_id, student_id)
  );

-- `correct_attendance` changes the status of an existing row, and a corrected
-- row must still belong to a student in that class. The function already locks
-- and reads the row; the check is added there so the same rule holds on the
-- write path that actually changes data.
create or replace function public.correct_attendance(p_school uuid, p_record uuid, p_new_status text, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_old text;
  v_session uuid;
  v_student uuid;
  v_id uuid;
begin
  if not public.has_permission(p_school, 'attendance.correct') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_new_status not in ('present', 'absent', 'late', 'excused') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  select status, session_id, student_id into v_old, v_session, v_student
    from public.attendance_records
   where school_id = p_school and id = p_record
   for update;
  if v_old is null then raise exception 'Attendance record not found' using errcode = 'P0002'; end if;
  if not public.attendance_record_matches_enrolment(p_school, v_session, v_student) then
    raise exception 'This student is no longer enrolled in the register''s class' using errcode = '22023';
  end if;
  if v_old = p_new_status then raise exception 'The status is already %', v_old using errcode = '22023'; end if;
  update public.attendance_records set status = p_new_status where school_id = p_school and id = p_record;
  insert into public.attendance_corrections (school_id, record_id, old_status, new_status, reason, corrected_by)
  values (p_school, p_record, v_old, p_new_status, btrim(p_reason), auth.uid())
  returning id into v_id;
  return v_id;
end
$$;
