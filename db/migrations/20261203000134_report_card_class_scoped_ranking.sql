-- ============================================================================
-- Section 6, cycle 9 — the report card compared a student with the wrong pupils
--
-- MEASURED before the change, through the real RPC as an `authenticated` member
-- with `results.view`, on a school with two classes and a published paper:
--
--   * A Form One student who scored 40 on the only paper came back with
--     `position_in_subject = 3` and `cohort_size = 3` when his real cohort was
--     two Form One pupils and he was 2nd. The Form Two pupil's 90 was counted.
--   * Ties were broken by luck of the draw: two pupils on 80 against a classmate
--     on 90 were both reported as "3rd of 4" instead of joint 2nd, so neither the
--     position nor the rank was the number a parent would be shown at assembly.
--   * A pupil enrolled in the *previous* academic year, same class and subject,
--     inflated the cohort by one on a current-year report.
--
-- The causes, all in one function:
--   1. position and cohort were counted across every published paper in the
--      school for that subject, with no class filter at all — so a Form One
--      report ranked the pupil against Form Four;
--   2. `position` counted only strictly-better marks, ignoring the pupil's own
--      mark, so every tie was pushed one place down and nobody could ever be
--      1st unless they alone held the top mark;
--   3. the overall rank sub-select compared raw `sum(marks)` totals between
--      pupils who had sat different numbers of papers, and its cohort condition
--      (`e3.student_id = p_student`) did not tie the cohort to the report's
--      academic year, so last year's enrolment counted;
--   4. one row was returned per *paper*, not per subject, so a subject sat twice
--      appeared twice while `overall` summed both without de-duplicating.
--
-- What "position" now means, and it is stated once here so the UI and any future
-- reader cannot drift: places are counted over the pupils of the student's own
-- class within the report's academic year (the current year, or — when a term is
-- given — that term's year), on published results. Competition ranking is used:
-- a pupil's place is one more than the number of *other* pupils whose mark is
-- strictly higher, so equal marks share a place and the next place is skipped.
-- A percentage is rounded to one decimal for display only; positions and cohort
-- sizes are integers and are never rounded.
--
-- Deliberately unchanged: the authorization check, the shape of the JSON, and
-- the per-paper percentage (a CAT out of 25 is 100% of its own paper, which is
-- correct and is what teachers expect on a per-paper line).
-- ============================================================================

create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_year uuid;
  v_class uuid;
begin
  if not (public.has_permission(p_school, 'results.view') or public.is_guardian_of(p_school, p_student) or public.is_own_student(p_school, p_student)) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  -- The report is for exactly one academic year: the term's if a term was asked
  -- for, otherwise the current year. Everything below is scoped to it so history
  -- can never be mixed into a live report.
  if p_term is not null then
    select y.id into v_year
      from public.terms t
      join public.academic_years y on y.school_id = t.school_id and y.id = t.academic_year_id
     where t.school_id = p_school and t.id = p_term;
  end if;
  if v_year is null then
    select y.id into v_year
      from public.academic_years y
     where y.school_id = p_school and y.is_current
     limit 1;
  end if;

  -- The cohort is the student's class in that year. A student with no enrolment
  -- in the year gets a report with no positions rather than a school-wide rank.
  select e.class_id into v_class
    from public.student_enrollments e
   where e.school_id = p_school and e.student_id = p_student
     and e.academic_year_id = v_year and e.status = 'enrolled'
   limit 1;

  return (select jsonb_build_object(
    'student', (select jsonb_build_object('id', st.id, 'name', st.first_name || ' ' || st.last_name, 'admission_number', st.admission_number,
                                          'class_name', cl.name)
                from public.students st
                left join public.student_enrollments e on e.school_id = st.school_id and e.student_id = st.id and e.status = 'enrolled'
                     and e.academic_year_id = v_year
                left join public.classes cl on cl.school_id = e.school_id and cl.id = e.class_id
                where st.school_id = p_school and st.id = p_student),

    -- One row per subject. When a subject was sat more than once in the year the
    -- most recent published paper is the one shown, because a report card line is
    -- a subject, not a paper.
    'subjects', (select coalesce(jsonb_agg(x order by x.subject), '[]'::jsonb) from (
        select sub.name as subject, r.marks::float8 as marks, x2.max_marks::float8 as max_marks,
               round((r.marks / x2.max_marks * 100), 1)::float8 as percentage,
               -- Place within the student's own class: 1 + other pupils strictly better.
               case when v_class is null or v_year is null then null else
                 (select count(*) + 1 from public.exam_results r2
                    join public.exams x3 on x3.school_id = r2.school_id and x3.id = r2.exam_id
                     and x3.status = 'published' and x3.academic_year_id = v_year
                    join public.student_enrollments e2 on e2.school_id = r2.school_id and e2.student_id = r2.student_id
                     and e2.status = 'enrolled' and e2.academic_year_id = v_year and e2.class_id = v_class
                   where r2.school_id = r.school_id and r2.subject_id = r.subject_id and r2.is_current
                     and r2.marks > r.marks)::int
               end as position_in_subject,
               -- Cohort = the class's sitting pupils for this subject.
               case when v_class is null or v_year is null then null else
                 (select count(*)::int from public.exam_results r3
                    join public.exams x4 on x4.school_id = r3.school_id and x4.id = r3.exam_id
                     and x4.status = 'published' and x4.academic_year_id = v_year
                    join public.student_enrollments e3 on e3.school_id = r3.school_id and e3.student_id = r3.student_id
                     and e3.status = 'enrolled' and e3.academic_year_id = v_year and e3.class_id = v_class
                   where r3.school_id = r.school_id and r3.subject_id = r.subject_id and r3.is_current)
               end as cohort_size
        from (
          select distinct on (r.subject_id) r.id, r.school_id, r.subject_id, r.marks, r.exam_id
            from public.exam_results r
            join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id
             and x2.status = 'published' and x2.academic_year_id = v_year
           where r.school_id = p_school and r.student_id = p_student and r.is_current
             and (p_term is null or x2.term_id = p_term)
           order by r.subject_id, x2.held_on desc, r.entered_at desc
        ) r
        join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id
        join public.subjects sub on sub.school_id = r.school_id and sub.id = r.subject_id
      ) x),

    'overall', (select case when count(*) = 0 then null else
        jsonb_build_object('total_marks', sum(r.marks)::float8, 'max_marks', sum(x2.max_marks)::float8,
                           'percentage', round(sum(r.marks) / nullif(sum(x2.max_marks), 0) * 100, 1)::float8,
                           -- Overall place over the same class cohort and year. Compared on
                           -- percentage, not raw totals, so pupils who sat a different number of
                           -- papers (or papers with different maxima) are not ranked by paperwork.
                           'rank', case when v_class is null or v_year is null then null else
                             (select count(*) + 1 from (
                                select t.student_id,
                                       sum(t.marks) / nullif(sum(x3.max_marks), 0) as pct
                                  from (
                                    select distinct on (rr.subject_id, rr.student_id)
                                           rr.student_id, rr.subject_id, rr.marks, rr.exam_id
                                      from public.exam_results rr
                                      join public.exams xx on xx.school_id = rr.school_id and xx.id = rr.exam_id
                                       and xx.status = 'published' and xx.academic_year_id = v_year
                                      join public.student_enrollments ee on ee.school_id = rr.school_id
                                       and ee.student_id = rr.student_id and ee.status = 'enrolled'
                                       and ee.academic_year_id = v_year and ee.class_id = v_class
                                     where rr.school_id = p_school and rr.is_current
                                       and (p_term is null or xx.term_id = p_term)
                                     order by rr.subject_id, rr.student_id, xx.held_on desc, rr.entered_at desc
                                  ) t
                                  join public.exams x3 on x3.school_id = p_school and x3.id = t.exam_id
                                 where t.student_id <> p_student
                                 group by t.student_id
                               ) o
                               where o.pct > (
                                 select sum(t2.marks) / nullif(sum(x4.max_marks), 0)
                                   from (
                                     select distinct on (rr.subject_id)
                                            rr.subject_id, rr.marks, rr.exam_id
                                       from public.exam_results rr
                                       join public.exams xx on xx.school_id = rr.school_id and xx.id = rr.exam_id
                                        and xx.status = 'published' and xx.academic_year_id = v_year
                                      where rr.school_id = p_school and rr.student_id = p_student and rr.is_current
                                        and (p_term is null or xx.term_id = p_term)
                                      order by rr.subject_id, xx.held_on desc, rr.entered_at desc
                                   ) t2
                                   join public.exams x4 on x4.school_id = p_school and x4.id = t2.exam_id
                               ))::int
                           end
        ) end
      from (
        select distinct on (r.subject_id) r.id, r.school_id, r.subject_id, r.marks, r.exam_id
          from public.exam_results r
          join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id
           and x2.status = 'published' and x2.academic_year_id = v_year
         where r.school_id = p_school and r.student_id = p_student and r.is_current
           and (p_term is null or x2.term_id = p_term)
         order by r.subject_id, x2.held_on desc, r.entered_at desc
      ) r
      join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id)
  ));
end $$;

revoke all on function public.report_card(uuid,uuid,uuid) from public,anon;
grant execute on function public.report_card(uuid,uuid,uuid) to authenticated;
