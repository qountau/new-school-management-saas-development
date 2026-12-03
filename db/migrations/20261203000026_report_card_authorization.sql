-- Forward-only migration 70: enforce authorization inside the report-card RPC.
create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not (public.has_permission(p_school, 'results.view') or public.is_guardian_of(p_school, p_student) or public.is_own_student(p_school, p_student)) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return (select jsonb_build_object(
    'student', (select jsonb_build_object('id', st.id, 'name', st.first_name || ' ' || st.last_name, 'admission_number', st.admission_number,
                                          'class_name', cl.name)
                from public.students st
                left join public.student_enrollments e on e.school_id = st.school_id and e.student_id = st.id and e.status = 'enrolled'
                left join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
                left join public.classes cl on cl.school_id = e.school_id and cl.id = e.class_id
                where st.school_id = p_school and st.id = p_student),
    'subjects', (select coalesce(jsonb_agg(x order by x.subject) , '[]'::jsonb) from (
        select sub.name as subject, r.marks::float8 as marks, x2.max_marks::float8 as max_marks,
               round((r.marks / x2.max_marks * 100), 1)::float8 as percentage,
               (select count(*) + 1 from public.exam_results r2
                  join public.exams x3 on x3.school_id = r2.school_id and x3.id = r2.exam_id and x3.status = 'published'
                  where r2.school_id = r.school_id and r2.subject_id = r.subject_id and r2.is_current
                    and r2.marks > r.marks)::int as position_in_subject,
               (select count(*)::int from public.exam_results r3
                  join public.exams x4 on x4.school_id = r3.school_id and x4.id = r3.exam_id and x4.status = 'published'
                  where r3.school_id = r.school_id and r3.subject_id = r.subject_id and r3.is_current) as cohort_size
        from public.exam_results r
        join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id and x2.status = 'published'
        join public.subjects sub on sub.school_id = r.school_id and sub.id = r.subject_id
        where r.school_id = p_school and r.student_id = p_student and r.is_current
          and (p_term is null or x2.term_id = p_term)
      ) x),
    'overall', (select case when count(*) = 0 then null else
        jsonb_build_object('total_marks', sum(r.marks)::float8, 'max_marks', sum(x2.max_marks)::float8,
                           'percentage', round(sum(r.marks) / sum(x2.max_marks) * 100, 1)::float8,
                           'rank', (select count(*) + 1 from (
                              select r2.student_id, sum(r2.marks) as total
                              from public.exam_results r2 join public.exams x3 on x3.school_id = r2.school_id and x3.id = r2.exam_id and x3.status = 'published'
                              where r2.school_id = p_school and r2.is_current
                                and r2.student_id in (select e2.student_id from public.student_enrollments e2
                                                      join public.student_enrollments e3 on e3.school_id = e2.school_id
                                                        and e3.academic_year_id = e2.academic_year_id and e3.class_id = e2.class_id and e3.student_id = p_student and e3.status = 'enrolled'
                                                      where e2.school_id = p_school and e2.status = 'enrolled')
                              group by r2.student_id having sum(r2.marks) > (select sum(r4.marks) from public.exam_results r4
                                  join public.exams x5 on x5.school_id = r4.school_id and x5.id = r4.exam_id and x5.status = 'published'
                                  where r4.school_id = p_school and r4.student_id = p_student and r4.is_current)) t) + 1
        ) end
      from public.exam_results r join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id and x2.status = 'published'
      where r.school_id = p_school and r.student_id = p_student and r.is_current and (p_term is null or x2.term_id = p_term))
  ));
end $$;
revoke all on function public.report_card(uuid,uuid,uuid) from public,anon;
grant execute on function public.report_card(uuid,uuid,uuid) to authenticated;
