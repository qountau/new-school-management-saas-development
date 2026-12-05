-- ============================================================================
-- Cycle R6 — examination integrity is enforced by the tables, not only the RPCs
--
-- Finding (reproduced against the pre-fix schema): `exam_results` and `exams` are
-- writable by `authenticated` through RLS policies that only checked "holds the
-- permission" and "the actor column is me". Every domain rule of the
-- examinations batch lived *inside* `enter_exam_marks()` / `set_exam_status()`,
-- so any holder of `results.enter_marks` could bypass the RPCs with a direct
-- PostgREST/Supabase call:
--
--   1. insert a mark into a *published* exam for a pair with no existing row
--      (`report_card()` then counted it: 179/200 = 89.5%, subject position 1);
--   2. insert 999 marks on a 100-mark exam, or -1;
--   3. record marks for a subject that is not taught in the student's class;
--   4. `update exams set status='approved'|'published'` holding only
--      `results.enter_marks`, i.e. self-approve and self-publish results;
--   5. rewind a published exam to 'draft' and rename/re-scale it afterwards.
--
-- Fix shape (same philosophy as `expenses_guard` and the attendance triggers):
--
--   * `exams_guard` (BEFORE UPDATE/DELETE): a client session may not change an
--     exam's status at all — transitions belong to `set_exam_status()`, which
--     also records the audit trail — may not move an exam to another school/year/
--     author, may not touch a published exam, may not change the paper once marks
--     exist, and may not delete a published exam.
--   * `exam_results_guard` (BEFORE INSERT): the exam must still be a draft, the
--     mark must be within `max_marks`, the subject must be taught in every class
--     the student is currently enrolled in, and a correction supersedes the
--     previous current row (instead of dying on the partial unique index).
--   * `exam_results_write_guard` (BEFORE UPDATE/DELETE): marks are insert-only
--     history; only the supersede flag may move, and only downwards.
--
-- The guards are SECURITY INVOKER so `current_user` is the real caller and a
-- SECURITY DEFINER RPC (or the schema owner, or a cascade) is recognised as
-- trusted. The two privileged reads/writes they need are isolated in narrow
-- SECURITY DEFINER helpers that re-check `results.enter_marks` themselves, so a
-- direct call to a helper can never exceed what entering marks already allows.
-- The RPCs themselves are untouched: they keep their own validation and audit
-- rows, and their writes pass the guards because they run as the definer.
-- ============================================================================

-- ------------------------------------------------------------- trust probe ---
-- SECURITY INVOKER on purpose: inside a SECURITY DEFINER function `current_user`
-- is the definer, which is exactly how the guards tell an RPC/cascade/owner
-- write apart from a PostgREST session.
create or replace function public.exams_write_is_trusted()
returns boolean language sql stable set search_path = '' as $$
  select current_user not in ('authenticated', 'anon');
$$;
revoke all on function public.exams_write_is_trusted() from public, anon;
grant execute on function public.exams_write_is_trusted() to authenticated;

-- ------------------------------------------------------------ helper: state --
-- Everything a guard needs to know about an exam, read without exposing exams
-- the caller is not entitled to. Requires the caller to be able to enter marks.
create or replace function public._exam_guard_state(p_school uuid, p_exam uuid)
returns table (status text, max_marks numeric, marks_exist boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.has_permission(p_school, 'results.enter_marks') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return query
    select x.status, x.max_marks,
           exists (select 1 from public.exam_results r
                    where r.school_id = x.school_id and r.exam_id = x.id)
      from public.exams x
     where x.school_id = p_school and x.id = p_exam;
end $$;

-- ------------------------------------------------------ helper: supersede ----
-- The one privileged write the INSERT guard needs: retire the current mark for a
-- (exam, student, subject) so the new row becomes the current one. Bounded by the
-- same permission and draft-status rules, so calling it directly cannot retire a
-- mark the caller could not have replaced anyway.
create or replace function public._exam_result_supersede(
  p_school uuid, p_exam uuid, p_student uuid, p_subject uuid
) returns void language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  if not public.has_permission(p_school, 'results.enter_marks') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select status into v_status from public.exams where school_id = p_school and id = p_exam;
  if v_status is distinct from 'draft' then
    raise exception 'Marks for this exam are closed for entry' using errcode = '55006';
  end if;
  update public.exam_results r
     set is_current = false
   where r.school_id = p_school and r.exam_id = p_exam
     and r.student_id = p_student and r.subject_id = p_subject and r.is_current;
end $$;

revoke all on function public._exam_guard_state(uuid, uuid),
  public._exam_result_supersede(uuid, uuid, uuid, uuid) from public, anon;
grant execute on function public._exam_guard_state(uuid, uuid),
  public._exam_result_supersede(uuid, uuid, uuid, uuid) to authenticated;

-- ------------------------------------------------------- marks need a view --
-- The INSERT policy below reads `exams` under this SELECT policy, so it must be
-- satisfiable for a marks clerk who holds `results.enter_marks` but not
-- `results.view`. Everything else in migration 74's policy — in particular the
-- deliberately *school-scoped* role-key check instead of the tenant-wide
-- `is_teacher()` — is preserved verbatim: substituting `is_teacher()` here let a
-- teacher read another school's exam and was caught by
-- tests/db/section1-tenant-boundaries.test.mjs.
drop policy exams_select on public.exams;
create policy exams_select on public.exams for select to authenticated using (
  public.has_permission(school_id, 'results.view')
  or public.has_permission(school_id, 'results.enter_marks')
  or public.my_role_keys(school_id) && array['teacher','academic_officer','headmaster']::text[]
  or public.portal_can_view_published_exam(school_id, id, null)
);

-- ------------------------------------------------------------------ exams ----
create or replace function public.exams_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_state record;
begin
  if public.exams_write_is_trusted() then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    -- Deleting a draft removes its marks too; a published exam is evidence.
    if old.status = 'published' then
      raise exception 'A published exam cannot be deleted' using errcode = '42501';
    end if;
    return old;
  end if;

  if (new.school_id, new.academic_year_id, new.created_by)
     is distinct from (old.school_id, old.academic_year_id, old.created_by) then
    raise exception 'An exam cannot be moved to another school, year or author' using errcode = '42501';
  end if;

  if new.status is distinct from old.status then
    raise exception 'Use set_exam_status() to change an exam''s status' using errcode = '42501';
  end if;

  if old.status = 'published' then
    raise exception 'A published exam cannot be modified' using errcode = '42501';
  end if;

  if (new.name, new.kind, new.held_on, new.max_marks, new.term_id)
     is distinct from (old.name, old.kind, old.held_on, old.max_marks, old.term_id) then
    select * into v_state from public._exam_guard_state(old.school_id, old.id);
    if coalesce(v_state.marks_exist, true) then
      raise exception 'The paper of an exam that already has marks cannot be changed' using errcode = '42501';
    end if;
  end if;

  return new;
end $$;
create trigger exams_guard before update or delete on public.exams
  for each row execute function public.exams_guard();

-- ----------------------------------------------------------- exam_results ----
create or replace function public.exam_results_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_state record;
  v_marks numeric := new.marks;
begin
  -- A SECURITY DEFINER writer (enter_exam_marks) keeps control of its own row.
  if public.exams_write_is_trusted() then
    return new;
  end if;

  select * into v_state from public._exam_guard_state(new.school_id, new.exam_id);
  if v_state.status is null then
    raise exception 'Exam not found' using errcode = 'P0002';
  end if;
  if v_state.status <> 'draft' then
    raise exception 'Marks for this exam are closed for entry' using errcode = '55006';
  end if;
  if v_marks is null or v_marks < 0 or v_marks > v_state.max_marks or v_marks <> round(v_marks, 2) then
    raise exception 'Marks must be between 0 and % with at most 2 decimals', v_state.max_marks
      using errcode = '22023';
  end if;

  -- The subject must be taught in the class the student is enrolled in now
  -- (same rule as enter_exam_marks()). Every current enrollment must teach it,
  -- so a second enrollment cannot be used to smuggle an off-timetable subject in.
  if exists (
    select 1
    from public.student_enrollments e
    join public.students st on st.school_id = e.school_id and st.id = e.student_id
    where e.school_id = new.school_id and e.student_id = new.student_id and e.status = 'enrolled'
      and not exists (
        select 1 from public.class_subjects cs
         where cs.school_id = e.school_id and cs.class_id = e.class_id
           and cs.subject_id = new.subject_id
      )
  ) then
    raise exception 'That subject is not taught in the student''s class' using errcode = '22023';
  end if;

  -- One current row per (exam, student, subject): supersede, never duplicate.
  perform public._exam_result_supersede(new.school_id, new.exam_id, new.student_id, new.subject_id);
  new.is_current := true;
  new.entered_by := coalesce(auth.uid(), new.entered_by);
  new.entered_at := now();
  return new;
end $$;
create trigger exam_results_guard before insert on public.exam_results
  for each row execute function public.exam_results_guard();

create or replace function public.exam_results_write_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if public.exams_write_is_trusted() then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    raise exception 'Marks cannot be deleted; enter a corrected mark instead' using errcode = '42501';
  end if;

  -- Insert-only history: only the supersede flag may move, and only downwards.
  if (new.school_id, new.exam_id, new.student_id, new.subject_id, new.marks,
      new.entered_by, new.entered_at)
     is distinct from
     (old.school_id, old.exam_id, old.student_id, old.subject_id, old.marks,
      old.entered_by, old.entered_at) then
    raise exception 'A recorded mark cannot be edited' using errcode = '42501';
  end if;
  if new.is_current and not old.is_current then
    raise exception 'A superseded mark cannot be made current again' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger exam_results_write_guard before update or delete on public.exam_results
  for each row execute function public.exam_results_write_guard();

-- --------------------------------------------------------------- hardening ---
-- State the draft-only rule in the INSERT policy as well, so a direct insert is
-- refused by RLS (42501) before any trigger runs and the boundary is visible in
-- the policy catalog rather than only inside a trigger body.
drop policy exam_results_insert on public.exam_results;
create policy exam_results_insert on public.exam_results for insert to authenticated
  with check (
    public.has_permission(school_id, 'results.enter_marks')
    and entered_by = auth.uid()
    and exists (
      select 1 from public.exams x
       where x.school_id = exam_results.school_id
         and x.id = exam_results.exam_id
         and x.status = 'draft'
    )
  );

comment on function public.exams_guard() is
  'Cycle R6: exam metadata/status are RPC-only for API roles; a published exam is frozen.';
comment on function public.exam_results_guard() is
  'Cycle R6: draft-only entry, max_marks range, taught-subject rule and correction supersede for direct inserts.';
comment on function public.exam_results_write_guard() is
  'Cycle R6: exam marks are insert-only history for API roles.';
