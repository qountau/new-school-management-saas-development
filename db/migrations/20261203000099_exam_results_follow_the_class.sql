-- Section 4, cycle 2 — finding C2-02, the same defect as C2-01 on `exam_results`.
--
-- `exam_results_select` asked only `has_permission(school_id,'results.view')`, which every
-- teacher holds school-wide. A teacher of Form 1 could therefore read a Form 2 pupil's marks.
--
-- A mark row carries no class of its own, so the class comes from the pupil's enrollment in
-- the exam's academic year. If the pupil has no enrollment in that year there is nothing that
-- makes them "this teacher's pupil", and the answer is no.

create or replace function public.may_read_exam_result(p_school uuid, p_student uuid, p_exam uuid, p_current boolean)
returns boolean language sql stable security definer set search_path = '' as $$
  select
    -- the portal path, unchanged: a family sees its own child's published result
    (p_current and public.portal_can_view_published_exam(p_school, p_exam, p_student))
    or (
      public.has_permission(p_school, 'results.view')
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
    )
$$;
revoke all on function public.may_read_exam_result(uuid, uuid, uuid, boolean) from public, anon;
grant execute on function public.may_read_exam_result(uuid, uuid, uuid, boolean) to authenticated;

drop policy if exists exam_results_select on public.exam_results;
create policy exam_results_select on public.exam_results for select to authenticated
  using (public.may_read_exam_result(school_id, student_id, exam_id, is_current));
