-- Section 4 (S4-06, owner decision) — a teacher sees the students they teach.
--
-- MEASURED BEFORE (fresh database): a teacher holding `students.view` read an unrelated
-- child who was enrolled in no class at all — 1 row out of 1. `students_select` was
-- `has_permission(school_id,'students.view') OR is_guardian_of(...) OR is_own_student(...)`,
-- and `students.view` is granted to the teacher role by the onboarding template, so the
-- permission was school-wide and the assignment tables were never consulted.
--
-- The owner's decision: a teacher sees only students in the classes/subjects they are
-- assigned to. Everyone else who holds `students.view` (headmaster, school admin, academic
-- officer, bursar, receptionist) keeps the school-wide view — a bursar who could only see
-- the pupils they "teach" could not bill a family.
--
-- The join is deliberately on the ACADEMIC YEAR as well as the class: a teacher assigned to
-- Form 2 in 2025 must not keep seeing 2025's children after they move to Form 3 in 2026.
-- `teacher_assignments.stream_id` is optional, so a null stream means "the whole class" and
-- a stream means "that stream only".
--
-- History is kept readable: an enrollment that ended (`left`, `completed`) is still visible
-- to the teacher of that class, because a teacher needs the class list they taught. Statuses
-- that never denote a live placement (`left`) are excluded; `completed`/`promoted`/`repeated`
-- are past placements of the same class and stay.

create or replace function public.teaches_student(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.school_memberships m
    join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
    join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
    join public.teacher_assignments ta
      on ta.school_id = m.school_id and ta.membership_id = m.id
    join public.student_enrollments e
      on e.school_id = ta.school_id
     and e.class_id = ta.class_id
     and e.academic_year_id = ta.academic_year_id
     and (ta.stream_id is null or e.stream_id = ta.stream_id)
    where m.school_id = p_school
      and m.user_id = auth.uid()
      and m.status = 'active'
      and r.key = 'teacher'
      and e.student_id = p_student
      and e.status in ('enrolled', 'promoted', 'repeated', 'completed')
  )
$$;

revoke all on function public.teaches_student(uuid, uuid) from public, anon;
grant execute on function public.teaches_student(uuid, uuid) to authenticated;

-- True when the caller's ONLY staff role in this school is `teacher`. A headmaster who also
-- teaches keeps the school-wide view, and so does a teacher who is also the academic officer.
create or replace function public.is_teaching_only(p_school uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.my_role_keys(p_school) && array['teacher']::text[]
     and not public.my_role_keys(p_school) && array[
           'school_owner', 'headmaster', 'school_admin', 'academic_officer', 'accountant', 'receptionist'
         ]::text[]
$$;

revoke all on function public.is_teaching_only(uuid) from public, anon;
grant execute on function public.is_teaching_only(uuid) to authenticated;

-- One predicate for "may this person see this student", used by every policy that used to
-- ask only "does this person hold students.view".
create or replace function public.may_view_student(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_own_student(p_school, p_student)
      or public.is_guardian_of(p_school, p_student)
      or (
        public.has_permission(p_school, 'students.view')
        and (
          not public.is_teaching_only(p_school)
          or public.teaches_student(p_school, p_student)
        )
      )
$$;

revoke all on function public.may_view_student(uuid, uuid) from public, anon;
grant execute on function public.may_view_student(uuid, uuid) to authenticated;

-- ---------- the student record itself ----------

drop policy if exists students_select on public.students;
create policy students_select on public.students for select to authenticated
  using (public.may_view_student(school_id, id));

-- An assignment listing is not sensitive on its own, but it names children, so it follows
-- the same rule.
drop policy if exists student_enrollments_select on public.student_enrollments;
create policy student_enrollments_select on public.student_enrollments for select to authenticated
  using (public.may_view_student(school_id, student_id));

-- A teacher who may not see a child must not be able to reach that child's family either.
drop policy if exists student_guardians_select on public.student_guardians;
create policy student_guardians_select on public.student_guardians for select to authenticated
  using (
    public.has_permission(school_id, 'guardians.manage')
    or public.may_view_student(school_id, student_id)
  );

-- `guardians` used to be readable by anyone holding `students.view`, i.e. every teacher could
-- read every parent's phone number and email. Keep the manage path, and otherwise require that
-- the caller may view at least one of that guardian's children.
--
-- NOTE: an earlier draft of this policy added a bare `user_id = auth.uid()` clause so a
-- guardian could read their own record. That is WRONG and S1-014's test caught it: a REVOKED
-- guardian still satisfies it, so a parent whose link was severed kept reading their own
-- phone/address row (1 !== 0). The original policy gated "my own record" behind an active
-- `student_guardians` link; the clause below keeps that, expressed through may_view_student.
drop policy if exists guardians_select on public.guardians;
create policy guardians_select on public.guardians for select to authenticated
  using (
    public.has_permission(school_id, 'guardians.manage')
    or exists (
      select 1
      from public.student_guardians sg
      where sg.school_id = guardians.school_id
        and sg.guardian_id = guardians.id
        and public.may_view_student(sg.school_id, sg.student_id)
    )
  );
