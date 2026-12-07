-- ============================================================================
-- Section 6, cycle 11 — the student list costs seconds at the plan ceiling
--
-- MEASURED on a disposable database at the `growth` plan's ceiling (2,000
-- pupils, 8 classes, one current year, a `school_admin` who really does hold
-- `students.view` — confirmed with has_permission, not assumed), connected as
-- the app role `authenticated` so row level security applies, statements warm:
--
--   pager count           7,624 ms
--   page 1                3,504 ms
--   page 1,000 (deep)     6,687 ms
--   search                3,478 ms
--
-- With row level security not applying (`set role postgres`) the same queries
-- are 18.4 / 1.0 / 49.4 ms. The data access was fine; the POLICY was the cost.
--
-- `may_view_student(school_id, id)` ran once per candidate row, and each call
-- was a chain of SECURITY DEFINER subqueries. Measured per call, warm:
--
--   is_school_member   0.37 ms
--   is_own_student     0.57 ms
--   is_guardian_of     0.70 ms
--   has_permission     1.18 ms
--   ---------------------------------
--   may_view_student   3.79 ms per row
--
-- Reordering the branches inside those functions barely helped (7.6 s -> 5.4 s)
-- because the expense is not the logic — it is INVOKING a function per row.
-- Measured on the same 2,000 rows:
--
--   per-row function call                                   2,381 ms
--   the same permission JOIN, uncorrelated                      5 ms
--   the full four-branch rule, uncorrelated                    14 ms
--
-- The subtle trap: a policy written
--     id in (select student_id from visible_students(school_id))
-- STILL runs the function once per row, because `school_id` comes from the row
-- being tested. Measured: 2,604 ms. Written with no row reference at all it
-- costs 4 ms, and the planner emits `hashed SubPlan ... loops=1`.
--
-- So the rule takes NO row-derived argument. It is derived from auth.uid() once
-- per statement, and each policy asks whether the row's school/student is in
-- that scope.
--
--   before: correlated per-row function      2,604 ms
--   after:  uncorrelated scope, one row      14 ms
--
-- There is deliberately NO separate "sees everything" fast path. A boolean
-- shortcut is a second copy of the rule that can drift from the first — and a
-- first draft of this migration did exactly that, with an `and`/`or` precedence
-- slip that would have shown a leadership role every pupil without holding
-- `students.view`. One rule, one place.
--
-- Nobody gains a row they could not read before: the branches, the enrolment
-- statuses and the teaching-only carve-out are copied from the live
-- definitions of may_view_student / teaches_student / is_teaching_only.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The rule, as the caller's visibility SCOPE, one row per thing they may see.
--
-- `all_students = true` with a null student_id means "every pupil of this
-- school"; the other rows name one pupil each. Taking no argument is what lets
-- the planner evaluate it once per statement — see the note above. Returning
-- the school-wide answer as a ROW rather than enumerating every visible pupil
-- matters for a second reason: an `INSERT ... RETURNING` must satisfy this
-- policy for the row it just wrote, and a pupil who did not exist when a
-- precomputed set of ids was built is not in it. `createStudent` really does
-- `insert ... returning id` (src/dal/students.ts:87), so a set of ids broke
-- admission. A scope row keyed on the school answers for the new row too.
--
--   * school-wide readers: `students.view` and NOT teaching-only. The role list
--     is the one `is_teaching_only` uses, so a headmaster who also teaches keeps
--     the school-wide view.
--   * the child themself, through an enabled student portal.
--   * a guardian of the child, on an active guardianship.
--   * a teacher of a class (and stream, when the assignment names one) the
--     child was enrolled in, in that assignment's academic year. `left` is
--     excluded; `completed`/`promoted`/`repeated` stay, so a teacher keeps the
--     class list they taught.
-- Every branch requires an active membership of an active school — the gate
-- is_school_member applied on the way in.
-- ---------------------------------------------------------------------------
create or replace function public.visible_student_scope()
returns table (school_id uuid, student_id uuid, all_students boolean)
language sql stable security definer set search_path = '' as $$
  with me as (
    select m.school_id, m.id as membership_id
    from public.school_memberships m
    join public.schools sc on sc.id = m.school_id
    where m.user_id = auth.uid() and m.status = 'active' and sc.status = 'active'
  ), my_roles as (
    select me.membership_id, r.key
    from me
    join public.membership_roles mr on mr.membership_id = me.membership_id and mr.school_id = me.school_id
    join public.roles r on r.id = mr.role_id and r.school_id = me.school_id
  ), flags as (
    select me.school_id, me.membership_id,
      exists (select 1 from my_roles where key = 'teacher')
        and not exists (
          select 1 from my_roles
          where key in ('school_owner','headmaster','school_admin','academic_officer','accountant','receptionist')
        ) as teaching_only,
      exists (
        select 1
        from public.membership_roles mr
        join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
        join public.permissions pm on pm.id = rp.permission_id
        where mr.membership_id = me.membership_id and pm.key = 'students.view'
      ) as can_view_all
    from me
  )
  -- a school-wide reader: the whole school, named once
  select f.school_id, null::uuid, true
  from flags f
  where f.can_view_all and not f.teaching_only
  union all
  -- the child themself
  select s.school_id, s.id, false
  from flags f
  join public.students s on s.school_id = f.school_id
  join public.school_settings ss on ss.school_id = s.school_id
  where s.user_id = auth.uid() and ss.student_portal_enabled
  union all
  -- a guardian of the child
  select sg.school_id, sg.student_id, false
  from flags f
  join public.student_guardians sg on sg.school_id = f.school_id and sg.active
  join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
  where g.user_id = auth.uid()
  union all
  -- a teacher of a class the child was enrolled in
  select e.school_id, e.student_id, false
  from flags f
  join public.teacher_assignments ta on ta.school_id = f.school_id and ta.membership_id = f.membership_id
  join public.student_enrollments e
    on e.school_id = ta.school_id
   and e.class_id = ta.class_id
   and e.academic_year_id = ta.academic_year_id
   and (ta.stream_id is null or e.stream_id = ta.stream_id)
  where f.teaching_only
    and e.status in ('enrolled', 'promoted', 'repeated', 'completed')
$$;

revoke all on function public.visible_student_scope() from public, anon;
grant execute on function public.visible_student_scope() to authenticated;

-- ---------------------------------------------------------------------------
-- 2. `may_view_student` keeps its signature and its answer — other code and
--    the guardians policy call it — but it is now a lookup in the scope above,
--    not a chain of functions.
-- ---------------------------------------------------------------------------
create or replace function public.may_view_student(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.visible_student_scope() v
    where v.school_id = p_school
      and (v.all_students or v.student_id = p_student)
  )
$$;

revoke all on function public.may_view_student(uuid, uuid) from public, anon;
grant execute on function public.may_view_student(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The policies. The function takes no row-derived argument, so the planner
--    evaluates it once per statement and the per-row test is a membership
--    probe. The row's own school and id are compared inside the subquery.
-- ---------------------------------------------------------------------------
drop policy if exists students_select on public.students;
create policy students_select on public.students for select to authenticated
  using (
    exists (
      select 1 from public.visible_student_scope() v
      where v.school_id = students.school_id
        and (v.all_students or v.student_id = students.id)
    )
  );

drop policy if exists student_enrollments_select on public.student_enrollments;
create policy student_enrollments_select on public.student_enrollments for select to authenticated
  using (
    exists (
      select 1 from public.visible_student_scope() v
      where v.school_id = student_enrollments.school_id
        and (v.all_students or v.student_id = student_enrollments.student_id)
    )
  );

drop policy if exists student_guardians_select on public.student_guardians;
create policy student_guardians_select on public.student_guardians for select to authenticated
  using (
    exists (
      select 1 from public.visible_student_scope() v
      where v.school_id = student_guardians.school_id
        and (v.all_students or v.student_id = student_guardians.student_id)
    )
  );

-- guardians keeps its `guardians.manage` escape hatch and asks the same rule.
drop policy if exists guardians_select on public.guardians;
create policy guardians_select on public.guardians for select to authenticated
  using (
    public.has_permission(school_id, 'guardians.manage')
    or exists (
      select 1 from public.student_guardians sg
      where sg.school_id = guardians.school_id
        and sg.guardian_id = guardians.id
        and public.may_view_student(sg.school_id, sg.student_id)
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Remove the superseded helpers, now that no policy references them, so the
--    visibility rule exists in exactly one place.
-- ---------------------------------------------------------------------------
drop function if exists public.can_view_all_students(uuid);
drop function if exists public.visible_students(uuid);
drop function if exists public.visible_student_pairs();

-- ---------------------------------------------------------------------------
-- 5. Indexes for the list's own access paths. Both were measured; neither is
--    speculative.
--
-- `students (school_id)`: "how many pupils does this school have" becomes an
--   index-only scan over a narrow index instead of a heap scan that also
--   fetches the wide student row.
-- `student_enrollments (school_id, student_id)` partial on live placements: the
--   list's enrolment join had no index leading with school_id. Before the table
--   was analysed the plan showed
--   `Rows Removed by Join Filter: 3998000` (2,000 x 2,000); after analysis it
--   fell back to a full sequential scan of the table for every page.
-- ---------------------------------------------------------------------------
create index if not exists students_school_idx on public.students (school_id);

create index if not exists student_enrollments_school_year_student_idx
  on public.student_enrollments (school_id, student_id)
  where status = 'enrolled';
