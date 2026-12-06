-- Section 4, cycle 2 — finding C2-01.
--
-- Cycle 1 (owner decision, S4-06) narrowed `students` so a teacher only sees the pupils in
-- classes they are assigned to. That fixed the person record and left the child's DATA open
-- one table down.
--
-- MEASURED BEFORE THIS FIX, on the survey's own fixture: a teacher assigned to Form 1 read
-- the attendance record of a pupil in Form 2 (1 row), because `attendance_records_select` was
--
--   has_permission(school_id,'attendance.view') OR is_guardian_of(...) OR is_own_student(...)
--
-- and `attendance.view` is held by every teacher, school-wide. `results.view` has the same
-- shape. A permission answers "what may this role do", never "whose child is this"; where a
-- row carries a student, both questions have to be asked.
--
-- The class a record belongs to is reachable through its session
-- (`attendance_records.session_id -> attendance_sessions.class_id`), so the teacher test is
-- the same one cycle 1 established, applied to that class and academic year.

-- Is the caller the teacher of THIS class in THIS year?
create or replace function public.teaches_class(p_school uuid, p_class uuid, p_year uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.school_memberships m
    join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
    join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
    join public.teacher_assignments ta
      on ta.school_id = m.school_id and ta.membership_id = m.id
    where m.school_id = p_school
      and m.user_id = auth.uid()
      and m.status = 'active'
      and r.key = 'teacher'
      and ta.class_id = p_class
      and (p_year is null or ta.academic_year_id = p_year)
  )
$$;
revoke all on function public.teaches_class(uuid, uuid, uuid) from public, anon;
grant execute on function public.teaches_class(uuid, uuid, uuid) to authenticated;

-- One predicate for "may this person read attendance/results for this student in this class".
create or replace function public.may_read_pupil_record(p_school uuid, p_student uuid, p_class uuid, p_year uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_own_student(p_school, p_student)
      or public.is_guardian_of(p_school, p_student)
      or (
        public.has_permission(p_school, 'attendance.view')
        and (
          not public.is_teaching_only(p_school)
          or public.teaches_class(p_school, p_class, p_year)
        )
      )
$$;
revoke all on function public.may_read_pupil_record(uuid, uuid, uuid, uuid) from public, anon;
grant execute on function public.may_read_pupil_record(uuid, uuid, uuid, uuid) to authenticated;

-- The session is looked up INSIDE a SECURITY DEFINER function, not in the policy body.
-- MEASURED: with the sub-select written directly in the policy, a parent's read of their own
-- child's attendance returned 0 rows, because `attendance_sessions` is itself RLS-filtered and
-- a parent holds no `attendance.view` — so the row the policy needed was invisible to the very
-- person the policy was trying to let through. A predicate that reads another protected table
-- must do it with the definer's rights, and then apply the rule itself.
create or replace function public.may_read_attendance_record(p_school uuid, p_student uuid, p_session uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select public.may_read_pupil_record(s.school_id, p_student, s.class_id, y.id)
    from public.attendance_sessions s
    left join lateral (
      select a.id from public.academic_years a
      where a.school_id = s.school_id
        and s.attendance_date between a.starts_on and a.ends_on
      limit 1
    ) y on true
    where s.school_id = p_school and s.id = p_session
  ), false)
$$;
revoke all on function public.may_read_attendance_record(uuid, uuid, uuid) from public, anon;
grant execute on function public.may_read_attendance_record(uuid, uuid, uuid) to authenticated;

drop policy if exists attendance_records_select on public.attendance_records;
create policy attendance_records_select on public.attendance_records for select to authenticated
  using (public.may_read_attendance_record(school_id, student_id, session_id));

-- An attendance session names a class and a date, so it leaks the roster of a class the
-- teacher does not teach. It follows the same rule.
drop policy if exists attendance_sessions_select on public.attendance_sessions;
create policy attendance_sessions_select on public.attendance_sessions for select to authenticated
  using (
    public.has_permission(school_id, 'attendance.view')
    and (
      not public.is_teaching_only(school_id)
      or public.teaches_class(school_id, class_id, null)
    )
  );

-- Cycle 2, follow-up: the WRITE side had the same gap, and worse.
--
-- `attendance_sessions_insert` checked only `attendance.record` and `taken_by = auth.uid()`,
-- so a teacher could open a register for ANY class in the school (the row just had to be
-- theirs). MEASURED: a teacher with no assignment at all created a session for another
-- class's roster.
--
-- A record and its session must both belong to a class the teacher is assigned to. The
-- records policy is rebuilt because it also has to agree with the session it points at.
drop policy if exists attendance_sessions_insert on public.attendance_sessions;
create policy attendance_sessions_insert on public.attendance_sessions for insert to authenticated
  with check (
    public.has_permission(school_id, 'attendance.record')
    and taken_by = auth.uid()
    and (
      not public.is_teaching_only(school_id)
      or public.teaches_class(school_id, class_id, null)
    )
  );

drop policy if exists attendance_records_insert on public.attendance_records;
create policy attendance_records_insert on public.attendance_records for insert to authenticated
  with check (
    public.has_permission(school_id, 'attendance.record')
    and marked_by = auth.uid()
    and exists (
      select 1 from public.attendance_sessions s
      where s.school_id = attendance_records.school_id
        and s.id = attendance_records.session_id
        and (
          not public.is_teaching_only(attendance_records.school_id)
          or public.teaches_class(attendance_records.school_id, s.class_id, null)
        )
    )
  );
