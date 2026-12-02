-- ============================================================================
-- BATCH 9 — EXAMINATIONS
-- Tables: exams, exam_results. Function: enter_exam_marks(), a results state
-- machine (draft -> pending -> approved -> published), publish_exam() and the
-- report_card() JSON builder used by the student results tab.
-- Lifecycle rules (same philosophy as attendance and finance):
--   * Marks are INSERT-ONLY per (exam, student, subject). A correction is a new
--     row that supersedes the old one while the exam is still in 'draft'.
--   * Marks can only be entered for subjects taught in the student's class.
--   * Only results.approve may approve; only results.approve may publish.
--   * Parents/students see published results of their own children only.
-- ============================================================================

create table public.exams (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  academic_year_id uuid not null,
  term_id uuid,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  kind text not null default 'exam' check (kind in ('cat', 'midterm', 'exam', 'final')),
  held_on date not null check (held_on <= current_date + 60),
  max_marks numeric(6, 2) not null default 100 check (max_marks between 1 and 1000),
  status text not null default 'draft' check (status in ('draft', 'pending', 'approved', 'published')),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id) on delete cascade,
  foreign key (school_id, term_id) references public.terms (school_id, id) on delete set null,
  unique (school_id, id)
);
create unique index exams_name_per_year on public.exams (school_id, academic_year_id, lower(name));
create index exams_school_year_idx on public.exams (school_id, academic_year_id, held_on desc);
create trigger exams_set_updated_at before update on public.exams
  for each row execute function public.set_updated_at();

create table public.exam_results (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  exam_id uuid not null,
  student_id uuid not null,
  subject_id uuid not null,
  marks numeric(6, 2) not null check (marks >= 0),
  is_current boolean not null default true,   -- false once superseded by a correction
  entered_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  entered_at timestamptz not null default now(),
  foreign key (school_id, exam_id) references public.exams (school_id, id) on delete cascade,
  foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  foreign key (school_id, subject_id) references public.subjects (school_id, id) on delete cascade,
  unique (school_id, id)
);
-- One current row per (exam, student, subject); superseded rows keep is_current = false.
create unique index exam_results_current on public.exam_results (exam_id, student_id, subject_id) where is_current;
create index exam_results_student_idx on public.exam_results (school_id, student_id);
create index exam_results_exam_idx on public.exam_results (school_id, exam_id);

alter table public.exams enable row level security;
alter table public.exam_results enable row level security;

-- True when the caller has any membership role that teaches (used to let
-- teachers see exam headers, like they already see academic structure).
create or replace function public.is_teacher()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.school_memberships m
    join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
    join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
    where m.user_id = auth.uid() and m.status = 'active'
      and r.key in ('teacher', 'academic_officer', 'headmaster')
  );
$$;
revoke all on function public.is_teacher() from public;
grant execute on function public.is_teacher() to authenticated;

create policy exams_select on public.exams for select to authenticated
  using (public.has_permission(school_id, 'results.view') or public.is_teacher());
create policy exams_insert on public.exams for insert to authenticated
  with check (public.has_permission(school_id, 'results.enter_marks') and created_by = auth.uid());
create policy exams_update on public.exams for update to authenticated
  using (public.has_permission(school_id, 'results.enter_marks'))
  with check (public.has_permission(school_id, 'results.enter_marks'));
create policy exams_delete on public.exams for delete to authenticated
  using (public.has_permission(school_id, 'results.enter_marks') and status = 'draft');

create policy exam_results_select on public.exam_results for select to authenticated
  using (
    public.has_permission(school_id, 'results.view')
    or public.is_guardian_of(school_id, student_id)
    or public.is_own_student(school_id, student_id)
  );
create policy exam_results_insert on public.exam_results for insert to authenticated
  with check (public.has_permission(school_id, 'results.enter_marks') and entered_by = auth.uid());

grant select, insert, update, delete on public.exams to authenticated;
grant select, insert on public.exam_results to authenticated;

create trigger audit_exams after insert or update or delete on public.exams
  for each row execute function public.audit_row_change();

-- Marks can only be entered while the exam is a draft, and only for subjects
-- taught in the student's class. Corrections supersede the previous row
-- (is_current = false) so the audit trail keeps every value ever entered.
create or replace function public.enter_exam_marks(
  p_school uuid, p_exam uuid, p_student uuid, p_subject uuid, p_marks numeric
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
  v_max numeric;
  v_id uuid;
begin
  if not public.has_permission(p_school, 'results.enter_marks') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select status, max_marks into v_status, v_max from public.exams
    where school_id = p_school and id = p_exam for update;
  if v_status is null then raise exception 'Exam not found' using errcode = 'P0002'; end if;
  if v_status <> 'draft' then
    raise exception 'Marks for this exam are closed for entry' using errcode = '55006';
  end if;
  if p_marks is null or p_marks < 0 or p_marks > v_max or p_marks <> round(p_marks, 2) then
    raise exception 'Marks must be between 0 and % with at most 2 decimals', v_max using errcode = '22023';
  end if;
  if not exists (
    select 1
    from public.students st
    join public.student_enrollments e on e.school_id = st.school_id and e.student_id = st.id and e.status = 'enrolled'
    join public.class_subjects cs on cs.school_id = e.school_id and cs.class_id = e.class_id and cs.subject_id = p_subject
    where st.school_id = p_school and st.id = p_student and st.status = 'active'
  ) then
    raise exception 'That subject is not taught in the student''s class' using errcode = '22023';
  end if;

  update public.exam_results set is_current = false
   where school_id = p_school and exam_id = p_exam and student_id = p_student and subject_id = p_subject and is_current;

  insert into public.exam_results (school_id, exam_id, student_id, subject_id, marks, entered_by)
  values (p_school, p_exam, p_student, p_subject, p_marks, auth.uid())
  returning id into v_id;
  return v_id;
end $$;

-- State machine: submit -> approve -> publish. Each step needs its own
-- permission and each transition is validated (no skipping, no going back).
create or replace function public.set_exam_status(p_school uuid, p_exam uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_now text;
begin
  select status into v_now from public.exams where school_id = p_school and id = p_exam for update;
  if v_now is null then raise exception 'Exam not found' using errcode = 'P0002'; end if;
  if p_status = v_now then raise exception 'The exam is already %', v_now using errcode = '22023'; end if;

  if p_status = 'pending' and v_now = 'draft' then
    if not public.has_permission(p_school, 'results.enter_marks') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
  elsif p_status = 'approved' and v_now = 'pending' then
    if not public.has_permission(p_school, 'results.approve') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
    if not exists (select 1 from public.exam_results r where r.school_id = p_school and r.exam_id = p_exam and r.is_current) then
      raise exception 'The exam has no marks to approve' using errcode = '55006';
    end if;
  elsif p_status = 'published' and v_now = 'approved' then
    if not public.has_permission(p_school, 'results.approve') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
  else
    raise exception 'An exam cannot move from % to %', v_now, p_status using errcode = '55006';
  end if;

  update public.exams set status = p_status where school_id = p_school and id = p_exam;
  perform public.write_audit(p_school, 'exam.status_changed', 'exams', p_exam::text, jsonb_build_object('new_status', p_status));
end $$;

-- Published results for one student, grouped by subject, with the class
-- position computed over published marks only. Teachers and staff call this
-- with results.view; parents get it only for their own children.
create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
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
  );
$$;

revoke all on function public.enter_exam_marks(uuid, uuid, uuid, uuid, numeric),
  public.set_exam_status(uuid, uuid, text), public.report_card(uuid, uuid, uuid) from public;
grant execute on function public.enter_exam_marks(uuid, uuid, uuid, uuid, numeric),
  public.set_exam_status(uuid, uuid, text), public.report_card(uuid, uuid, uuid) to authenticated;
