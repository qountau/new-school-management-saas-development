-- Section 4, cycle 3 — finding C3-01: a teacher could enter a mark for a pupil they do not teach.
--
-- MEASURED on a fresh database. A teacher assigned only to Form 1 ran:
--
--   insert into public.exam_results (…, student_id => <a Form 2 pupil>, marks => 91, entered_by => self)
--
-- and it was ACCEPTED. `exam_results_insert` checked only
-- `has_permission(school_id,'results.enter_marks') and entered_by = auth.uid()`, so the
-- permission was school-wide and the row merely had to be attributed to the person inserting
-- it. Reading was narrowed in cycle 2 (C2-02); writing was not, which is the worse half: a
-- forged mark ends up in a published report card and nobody can tell it apart from a real one.
--
-- The insert policy now requires the same claim the read policy requires — the pupil must be
-- enrolled in that exam's academic year in a class the caller teaches.

create or replace function public.may_enter_exam_result(p_school uuid, p_student uuid, p_exam uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select
    public.has_permission(p_school, 'results.enter_marks')
    and (
      not public.is_teaching_only(p_school)
      or exists (
        select 1
        from public.exams x
        join public.student_enrollments e
          on e.school_id = x.school_id
         and e.student_id = p_student
         and e.academic_year_id = x.academic_year_id
        where x.school_id = p_school
          and x.id = p_exam
          and public.teaches_class(p_school, e.class_id, x.academic_year_id)
      )
    )
$$;
revoke all on function public.may_enter_exam_result(uuid, uuid, uuid) from public, anon;
grant execute on function public.may_enter_exam_result(uuid, uuid, uuid) to authenticated;

drop policy if exists exam_results_insert on public.exam_results;
create policy exam_results_insert on public.exam_results for insert to authenticated
  with check (
    entered_by = auth.uid()
    and public.may_enter_exam_result(school_id, student_id, exam_id)
  );
