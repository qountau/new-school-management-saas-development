-- Forward-only migration 74: a portal user may see only published current
-- results belonging to their own linked student. Staff access is unchanged.
-- The helper also authorizes the exam header needed by portal result joins;
-- it returns only a boolean and always binds the caller to the linked student.
create function public.portal_can_view_published_exam(p_school uuid,p_exam uuid,p_student uuid default null)
returns boolean language sql stable security definer set search_path='' as $$
 select exists (
  select 1 from public.exams e
  join public.exam_results r on r.school_id=e.school_id and r.exam_id=e.id
  where e.school_id=p_school and e.id=p_exam and e.status='published' and r.is_current
    and (p_student is null or r.student_id=p_student)
    and (public.is_guardian_of(e.school_id,r.student_id) or public.is_own_student(e.school_id,r.student_id))
 )
$$;
revoke all on function public.portal_can_view_published_exam(uuid,uuid,uuid) from public,anon;
grant execute on function public.portal_can_view_published_exam(uuid,uuid,uuid) to authenticated;

drop policy exams_select on public.exams;
create policy exams_select on public.exams for select to authenticated using (
 public.has_permission(school_id,'results.view')
 or public.my_role_keys(school_id) && array['teacher','academic_officer','headmaster']::text[]
 or public.portal_can_view_published_exam(school_id,id,null)
);

drop policy exam_results_select on public.exam_results;
create policy exam_results_select on public.exam_results for select to authenticated using (
 public.has_permission(school_id,'results.view')
 or (is_current and public.portal_can_view_published_exam(school_id,exam_id,student_id))
);
