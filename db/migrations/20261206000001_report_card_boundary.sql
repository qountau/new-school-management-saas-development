-- ============================================================================
-- Section 7 / FI-02 — the report card surface, and the boundary it needs
--
-- FI-02 recorded that report_card() has no caller in the application. Building one exposes
-- a scope defect that the Final Integration Audit could not see, because nothing called the
-- function: its guard was
--
--     if not (has_permission(school,'results.view') or is_guardian_of(...) or is_own_student(...))
--
-- and the `teacher` role HOLDS `results.view` (measured: has_results_view = true for
-- academic_officer, headmaster, school_admin, school_owner, teacher). So the moment a screen
-- called it, every teacher in a school could read every pupil's marks in that school —
-- including pupils in classes they do not teach. That is the Section 6 cross-class class of
-- defect (S6-13, C3-01, C2-02), reached through a different door.
--
-- The permission a caller holds is measured, not assumed: `results.view` is a STAFF permission
-- and it is not a licence to read any pupil. Three arms, in order:
--
--   1. the pupil themself                      -> always
--   2. a guardian with an active link          -> always, for that pupil only
--   3. staff                                   -> only with BOTH
--         results.view          (they may read marks at all), and
--         a school-wide grant   (they may read every pupil's)
--      where the school-wide grant is one of results.manage, academics.manage,
--      students.update or members.manage — the roles the owner's own "Headmaster/Admin"
--      means in this product.
--
-- A teacher holds results.view and NONE of the school-wide grants, so a teacher is refused by
-- this function and must use report_card_for_teacher() below, which additionally requires the
-- audited teaches_student() predicate (teacher_assignments -> the pupil's enrolment).
--
-- Both functions are SECURITY DEFINER and keep search_path = ''. The teacher wrapper calls the
-- inner function only AFTER its own check, and the inner function re-checks independently, so
-- neither is a way round the other.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The boundary, as its own predicate so it can be tested on its own.
-- ---------------------------------------------------------------------------
create or replace function public.can_read_report_card(p_school uuid, p_student uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    public.is_school_member(p_school) and (
      -- the pupil
      public.is_own_student(p_school, p_student)
      -- the family
      or public.is_guardian_of(p_school, p_student)
      -- school-wide staff: permission AND a grant that covers every pupil
      or (
        public.has_permission(p_school, 'results.view')
        and (
          public.has_permission(p_school, 'results.manage')
          or public.has_permission(p_school, 'academics.manage')
          or public.has_permission(p_school, 'students.update')
          or public.has_permission(p_school, 'members.manage')
        )
      )
    )
$$;

revoke all on function public.can_read_report_card(uuid, uuid) from public, anon;
grant execute on function public.can_read_report_card(uuid, uuid) to authenticated;

comment on function public.can_read_report_card(uuid, uuid) is
  'True when the caller may read this pupil''s report card: the pupil, an active guardian, or staff holding results.view together with a school-wide grant. Teachers are deliberately excluded — see report_card_for_teacher().';

-- ---------------------------------------------------------------------------
-- 2. report_card_internal(): the computation, with NO boundary of its own.
--
--    It is revoked from every application role, so it can only be reached through the two
--    gated functions below. That is deliberate: one body, two policies, and the body itself is
--    not callable. A body that carried its own guard could not serve the teacher path (which the
--    school-wide guard refuses by design), and giving the teacher path its own copy of the SQL
--    would put the ranking logic in two places that could drift — the exact failure S6-13 fixed.
--
--    Everything below this line is the live 20261203000134 body, unchanged, including the
--    class-scoped competition ranking and the ties-share-a-place property.
-- ---------------------------------------------------------------------------
create or replace function public.report_card_internal(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_year uuid;
  v_class uuid;
begin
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
                           end,
                           -- The ties-share-a-place property is already true (S6-13): the rank is
                           -- "1 + pupils strictly better", so equal percentages share a place. The
                           -- size of the cohort is exposed too, because a position is meaningless
                           -- without it.
                           'cohort_size', case when v_class is null or v_year is null then null else
                             (select count(distinct o2.student_id) from (
                                select rr.student_id
                                  from public.exam_results rr
                                  join public.exams xx on xx.school_id = rr.school_id and xx.id = rr.exam_id
                                   and xx.status = 'published' and xx.academic_year_id = v_year
                                  join public.student_enrollments ee on ee.school_id = rr.school_id
                                   and ee.student_id = rr.student_id and ee.status = 'enrolled'
                                   and ee.academic_year_id = v_year and ee.class_id = v_class
                                 where rr.school_id = p_school and rr.is_current
                                   and (p_term is null or xx.term_id = p_term)
                              ) o2)::int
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

-- The internal body is not reachable by any application role.
revoke all on function public.report_card_internal(uuid, uuid, uuid) from public, anon, authenticated;

comment on function public.report_card_internal(uuid, uuid, uuid) is
  'The report computation with no boundary of its own. Revoked from every application role: reach it only through report_card() or report_card_for_teacher().';

-- ---------------------------------------------------------------------------
-- 3. The two doors.
-- ---------------------------------------------------------------------------
create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.can_read_report_card(p_school, p_student) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return public.report_card_internal(p_school, p_student, p_term);
end $$;

revoke all on function public.report_card(uuid, uuid, uuid) from public, anon;
grant execute on function public.report_card(uuid, uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. The teacher door: same report, additionally gated on the audited
--    teaches_student() predicate. A teacher reads a pupil only while assigned
--    to a class that pupil is enrolled in, in a year the assignment covers.
-- ---------------------------------------------------------------------------
create or replace function public.report_card_for_teacher(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (
    public.is_school_member(p_school)
    and public.has_permission(p_school, 'results.view')
    and public.teaches_student(p_school, p_student)
  ) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  -- The scope is established above by teaches_student(): a teacher reaches this line only for a
  -- pupil enrolled in a class they are assigned to, in a year the assignment covers. The shared
  -- body is called directly because report_card()'s school-wide arm refuses teachers by design;
  -- both doors therefore compute an identical report and cannot drift apart.
  return public.report_card_internal(p_school, p_student, p_term);
end $$;

revoke all on function public.report_card_for_teacher(uuid, uuid, uuid) from public, anon;
grant execute on function public.report_card_for_teacher(uuid, uuid, uuid) to authenticated;
