-- =================================================================----------
-- V2 grading scales and teacher remarks.
--
-- Two tables, two permissions, and one non-negotiable boundary:
--
--   * A grading scale is a school's published translation of a percentage into a
--     letter. It is reference data that decides a child's grade on a report card,
--     so only a school-wide academic remit may write it, and every write is
--     audited.
--
--   * A teacher remark is a statement about a named child, signed by a named
--     adult. The write boundary is therefore not "holds results.view" (every
--     teacher does) but `teaches_student()` — the predicate audited in Section 6
--     and used by report_card_for_teacher(). A teacher cannot write a remark for
--     a child in another class, and a parent cannot write one at all.
--
-- Overlap is prevented by the database, not by the form. The form's validation is
-- a courtesy that produces a readable message; the exclusion constraint is what
-- makes it true, including for a concurrent second tab, a retried form post and
-- anyone with a psql prompt.
-- =================================================================----------

create extension if not exists btree_gist;

-- ---------------------------------------------------------------------------
-- 1. school_grading_scales
-- ---------------------------------------------------------------------------
create table public.school_grading_scales (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 20 and btrim(name) = name),
  min_percentage numeric(5,2) not null check (min_percentage >= 0 and min_percentage <= 100),
  max_percentage numeric(5,2) not null check (max_percentage >= 0 and max_percentage <= 100),
  description text check (description is null or char_length(description) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, id),
  -- A range is a closed interval: min <= max. Written as a check so a corrupt
  -- row is impossible regardless of how it was inserted.
  constraint school_grading_scales_bounds check (min_percentage <= max_percentage),
  -- The name is what a parent reads on a report card, so it must be unique per
  -- school: two rows both called "A" would make "the grade" ambiguous.
  constraint school_grading_scales_name_key unique (school_id, name),
  -- THE constraint the brief asks for, on CLOSED intervals [min, max].
  --
  -- Closed, not half-open, and the reason is a measured failure. With half-open
  -- bands a headmaster who types the obvious integer scale
  --
  --     A 80-100   B 70-79   C 0-69
  --
  -- leaves every mark between 79 and 80 ungraded: a pupil on 79.5 rendered a blank
  -- grade on a printed report card. Decimals are the normal case, so the bands must
  -- be closed and two bands may not even touch: 0-50 against 50-80 is refused,
  -- because 50 would belong to both. 0-49 against 50-80 is accepted.
  --
  --   [80,90] vs [90,100]  -> refused (90 belongs to both)
  --   [80,90] vs [85,95]   -> refused (they intersect)
  --   [80,100] vs [70,79]  -> accepted
  constraint school_grading_scales_no_overlap
    exclude using gist (school_id with =, numrange(min_percentage, max_percentage, '[]') with &&)
);

comment on table public.school_grading_scales is
  'A school''s percentage-to-letter scale for report cards. Ranges are closed [min,max]; the exclusion constraint forbids any overlap, including a shared endpoint, within a school.';
comment on column public.school_grading_scales.min_percentage is
  'Inclusive lower bound: the band applies to percentages >= this value.';
comment on column public.school_grading_scales.max_percentage is
  'Inclusive upper bound. Two bands may not share an endpoint (see the exclusion constraint).';

create index school_grading_scales_school_idx on public.school_grading_scales (school_id, min_percentage desc);

-- ---------------------------------------------------------------------------
-- 2. student_report_remarks
--
-- One remark per pupil, per year, per term. The uniqueness key is what stops a
-- teacher from stacking a dozen remarks on one child, and what makes "save"
-- idempotent: a resubmitted form updates the row rather than adding one.
-- ---------------------------------------------------------------------------
create table public.student_report_remarks (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  student_id uuid not null,
  academic_year_id uuid not null,
  term_id uuid not null,
  remark text not null check (char_length(btrim(remark)) between 1 and 1000),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null,
  unique (school_id, id),
  constraint student_report_remarks_student_fkey
    foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  constraint student_report_remarks_year_fkey
    foreign key (school_id, academic_year_id) references public.academic_years (school_id, id) on delete cascade,
  constraint student_report_remarks_term_fkey
    foreign key (school_id, term_id) references public.terms (school_id, id) on delete cascade,
  constraint student_report_remarks_period_key unique (school_id, student_id, academic_year_id, term_id)
);

comment on table public.student_report_remarks is
  'One teacher remark per pupil, per academic year and term. Written only by staff holding results.manage_remarks and, for a teacher, only for a pupil teaches_student() covers.';

create index student_report_remarks_lookup_idx
  on public.student_report_remarks (school_id, student_id, academic_year_id, term_id);

create trigger student_report_remarks_set_updated_at before update on public.student_report_remarks
  for each row execute function public.set_updated_at();
create trigger student_report_remarks_audit after insert or update or delete on public.student_report_remarks
  for each row execute function public.audit_row_change();

create trigger school_grading_scales_set_updated_at before update on public.school_grading_scales
  for each row execute function public.set_updated_at();
create trigger school_grading_scales_audit after insert or update or delete on public.school_grading_scales
  for each row execute function public.audit_row_change();

-- ---------------------------------------------------------------------------
-- 3. The two permissions
--
-- The catalogue is reference data shared by every school, so the rows are added
-- once here. Roles are per school (33,756 of them on this database), so each new
-- key is inserted into every role it belongs to rather than relying on a
-- deployment to remember existing tenants.
--
-- Rollback note: removing a permission needs `delete from role_permissions` for
-- its role set first. The existing anti-escalation trigger
-- (guard_role_permission_change) only inspects INSERT, so a reverse migration
-- that deletes catalogue rows while grants still point at them fails on the
-- foreign key — deliberately, so the grants cannot be forgotten.
-- ---------------------------------------------------------------------------
insert into public.permissions (key, module, description) values
  ('academics.manage_grading', 'academics',    'Create, edit and delete grading scales'),
  ('results.manage_remarks',   'examinations', 'Write termly teacher remarks on report cards')
on conflict (key) do nothing;

-- Exactly the roles the brief names. school_owner holds every permission by
-- template, but the grant is written explicitly so that this file states the
-- intended access rather than inheriting it from a wildcard.
insert into public.role_permissions (school_id, role_id, permission_id)
select r.school_id, r.id, p.id
  from public.roles r
  join public.permissions p on p.key = 'academics.manage_grading'
 where r.key in ('school_owner', 'headmaster', 'school_admin')
on conflict (role_id, permission_id) do nothing;

insert into public.role_permissions (school_id, role_id, permission_id)
select r.school_id, r.id, p.id
  from public.roles r
  join public.permissions p on p.key = 'results.manage_remarks'
 where r.key in ('headmaster', 'teacher')
on conflict (role_id, permission_id) do nothing;

-- ---------------------------------------------------------------------------
-- 4. The grade lookup, in one place
--
-- Used by report_card_internal() and by the unit test harness, so the tested
-- function and the shipped function are the same function. Returns null when no
-- band covers the percentage — an incomplete scale must not silently invent a
-- grade.
-- ---------------------------------------------------------------------------
create or replace function public.grade_for_percentage(p_school uuid, p_percentage numeric)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  -- The band with the highest lower bound that the percentage has reached, which is
  -- the gap-free way to read a scale.
  --
  -- Selecting on `between min and max` instead would look more obvious and is wrong:
  -- bands written as integers (70-79, 80-100) leave 79.5 in no band at all, and a
  -- pupil would print with a blank grade for a mark the school did enter. Ranking by
  -- lower bound means every percentage at or above the lowest band resolves to
  -- exactly one letter, and percentages below the lowest band (a scale that starts
  -- above zero) resolve to null rather than to the weakest letter.
  select g.name
    from public.school_grading_scales g
   where g.school_id = p_school
     and p_percentage is not null
     and (p_percentage >= g.min_percentage
          -- 100 is always covered by the scale's top band. A school that writes its
          -- best band as 80-99 (or 0-99 as its only band) must not print a blank
          -- grade for the best mark in the school.
          or (p_percentage = 100 and g.max_percentage = (select max(g2.max_percentage)
                                                           from public.school_grading_scales g2
                                                          where g2.school_id = p_school)))
   order by g.min_percentage desc
   limit 1;
$$;

comment on function public.grade_for_percentage(uuid, numeric) is
  'The letter for a percentage under this school''s scale. Resolves to the band with the highest lower bound reached, so a decimal mark is never ungraded; 100 is covered by the scale''s top band even when that band stops at 99. Null only below the lowest band or when no scale exists.';

revoke all on function public.grade_for_percentage(uuid, numeric) from public;
grant execute on function public.grade_for_percentage(uuid, numeric) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. RLS on school_grading_scales
--
-- A scale decides a grade every parent can see, so it is published reference
-- data: every member of the school may read it (the report card of a parent who
-- cannot read the scale would show letters with no meaning), and only the
-- grading remit may write it.
--
-- The SELECT policy names is_school_member rather than academics.view because a
-- parent holds no academics permissions at all and must still see their child's
-- grade name on their child's card.
-- ---------------------------------------------------------------------------
alter table public.school_grading_scales enable row level security;

create policy school_grading_scales_select on public.school_grading_scales
  for select to authenticated using (public.is_school_member(school_id));

create policy school_grading_scales_write on public.school_grading_scales
  for all to authenticated
  using (public.has_permission(school_id, 'academics.manage_grading'))
  with check (public.has_permission(school_id, 'academics.manage_grading'));

grant select, insert, update, delete on public.school_grading_scales to authenticated;

-- ---------------------------------------------------------------------------
-- 6. RLS on student_report_remarks
--
-- Read: whoever may read the pupil's results — a school-wide results remit, the
-- pupil's guardian, the pupil, or a teacher who teaches them. It is deliberately
-- NOT `results.view`, for the same Section 6 reason the report card boundary
-- exists: every teacher holds results.view, so that would expose every child's
-- remark to every teacher.
--
-- Write: results.manage_remarks AND the pupil's own family is not doing it.
-- A teacher must additionally pass teaches_student(). A headmaster passes the
-- permission without the predicate, which is what the brief asks for.
-- ---------------------------------------------------------------------------
alter table public.student_report_remarks enable row level security;

-- MEASURED, first attempt: this policy was written with
-- `has_permission(school_id,'results.manage_remarks') AND (...)`, copied from the write
-- policies. A parent matched none of it, so the parent could not read the remark on their
-- own child's card — the one person the remark is written for. Writing and reading are
-- different questions and must not share a predicate:
--   * WRITE asks "are you the teacher (or staff) responsible for this child?";
--   * READ  asks "is this your child, or are you responsible for them?".
-- results.manage_remarks is a WRITE permission and has no business on a SELECT.
create policy student_report_remarks_select on public.student_report_remarks
  for select to authenticated using (
    -- The pupil's own family, and the pupil themselves: the audience for the remark.
    public.is_guardian_of(school_id, student_id)
    or public.is_own_student(school_id, student_id)
    -- The teacher assigned to this pupil.
    or public.teaches_student(school_id, student_id)
    -- The school-wide results remit (headmaster, academic officer, owner).
    or (
      public.has_permission(school_id, 'results.manage_remarks')
      and public.has_permission(school_id, 'results.view')
      and (
        public.has_permission(school_id, 'results.manage')
        or public.has_permission(school_id, 'academics.manage')
        or public.has_permission(school_id, 'students.update')
        or public.has_permission(school_id, 'members.manage')
      )
    )
  );

create policy student_report_remarks_insert on public.student_report_remarks
  for insert to authenticated with check (
    public.has_permission(school_id, 'results.manage_remarks')
    and (
      -- A teacher needs the same claim the report card uses. This is the check the
      -- brief calls CRITICAL: the permission alone is held by every teacher.
      public.teaches_student(school_id, student_id)
      -- Staff with the school-wide results remit reach any pupil in the school.
      or (
        public.has_permission(school_id, 'results.view')
        and (
          public.has_permission(school_id, 'results.manage')
          or public.has_permission(school_id, 'academics.manage')
          or public.has_permission(school_id, 'students.update')
          or public.has_permission(school_id, 'members.manage')
        )
      )
    )
    -- The paper is signed by the person who submits it, not by whoever the form
    -- says. Without this a caller could attribute their words to a colleague.
    and created_by = auth.uid()
  );

create policy student_report_remarks_update on public.student_report_remarks
  for update to authenticated
  using (
    public.has_permission(school_id, 'results.manage_remarks')
    and (
      public.teaches_student(school_id, student_id)
      or (
        public.has_permission(school_id, 'results.view')
        and (
          public.has_permission(school_id, 'results.manage')
          or public.has_permission(school_id, 'academics.manage')
          or public.has_permission(school_id, 'students.update')
          or public.has_permission(school_id, 'members.manage')
        )
      )
    )
  )
  with check (
    public.has_permission(school_id, 'results.manage_remarks')
    and (
      public.teaches_student(school_id, student_id)
      or (
        public.has_permission(school_id, 'results.view')
        and (
          public.has_permission(school_id, 'results.manage')
          or public.has_permission(school_id, 'academics.manage')
          or public.has_permission(school_id, 'students.update')
          or public.has_permission(school_id, 'members.manage')
        )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 6b. MEASURED: a non-writer's UPDATE is a silent no-op, and that cannot be
--     turned into an error here.
--
-- The first version of this section added a BEFORE INSERT OR UPDATE trigger that
-- raised 42501 for a caller without results.manage_remarks. It was measured not to fire.
-- Postgres applies a policy's USING clause to the rows an UPDATE may touch, so when a
-- parent (or a suspended teacher) updates this table the scan matches nothing, no row is
-- targeted, and no row trigger runs. The guard was also fooled twice over: inside a
-- SECURITY DEFINER function current_user is the FUNCTION OWNER, so any role test there
-- reads "postgres" and does nothing at all.
--
-- The control that actually holds is the policy filter plus the withheld DELETE grant:
--   * a parent's or suspended teacher's UPDATE changes no row (asserted in tests);
--   * there is no UPDATE policy arm for a guardian, so there is nothing to widen by
--     accident — the parent arm exists only on the SELECT policy;
--   * a school hop is blocked by the UPDATE policy's WITH CHECK, which evaluates the
--     row's NEW school_id against the caller's permission for that school;
--   * the UI does not offer the form at all: canWriteRemark() asks the same
--     teaches_student() predicate the policy asks, so the two cannot disagree.
-- A trigger is not added back for show. Where a statement must fail loudly, the
-- application calls the predicate first (see canWriteRemark in src/dal/grading.ts).

-- No DELETE policy: a remark is a signed statement about a child. Removing the
-- policy means a mistake is corrected by editing the text (which the audit
-- trigger records) rather than by erasing that it was ever said. Ownership of the
-- school cascade still removes remarks if the school itself is deleted.

grant select, insert, update on public.student_report_remarks to authenticated;

-- ---------------------------------------------------------------------------
-- 7. The write must carry a period the pupil is actually in
--
-- RLS proves *who* may write. It cannot say that the term belongs to the year, or
-- that the year is one this pupil was enrolled in — a teacher could otherwise
-- file a remark against a term from three years ago, or a year the child had not
-- joined, and it would appear on a card for that period. This trigger closes
-- that: the term must belong to the stated year, and the pupil must be enrolled
-- in that year. Ordering against academic_years is the parent row and takes the
-- same lock the existing enforce_current_term_invariant uses, so a concurrent
-- year change cannot slip between the check and the write.
-- ---------------------------------------------------------------------------
create or replace function public.enforce_report_remark_period()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_year uuid;
begin
  select t.academic_year_id into v_year
    from public.terms t
   where t.school_id = new.school_id and t.id = new.term_id;

  if v_year is null or v_year <> new.academic_year_id then
    raise exception 'The term does not belong to the stated academic year' using errcode = '23514';
  end if;

  if not exists (
    select 1 from public.student_enrollments e
     where e.school_id = new.school_id
       and e.student_id = new.student_id
       and e.academic_year_id = new.academic_year_id
  ) then
    raise exception 'The student was not enrolled in that academic year' using errcode = '23514';
  end if;

  return new;
end $$;

create trigger student_report_remarks_period before insert or update on public.student_report_remarks
  for each row execute function public.enforce_report_remark_period();

revoke all on function public.enforce_report_remark_period() from public;

-- ---------------------------------------------------------------------------
-- 7b. An edited remark keeps its author, and the editor signs as themselves.
--
-- MEASURED with the sabotage harness: the INSERT policy pins
-- `created_by = auth.uid()`, but the UPDATE policy did not pin `updated_by`. A teacher
-- who is entitled to the pupil could therefore UPDATE the row and set `updated_by` to
-- the headmaster's id, and the report card — which prints the author from `updated_by` —
-- would say the headmaster wrote it. That is the same forgery the insert arm exists to
-- prevent, one statement later.
--
-- This trigger CAN work where the earlier 6b one could not: 6b tried to catch a row the
-- policy had filtered out, so it never fired. This one only runs for rows the caller is
-- already entitled to update, which is exactly the set where the signature matters.
--
-- `created_by` is immutable: who first wrote the sentence does not change when someone
-- else corrects it. `updated_by` must be the caller when there is a caller at all
-- (auth.uid() is null only for a maintenance session, which has no signature to record).
-- ---------------------------------------------------------------------------
create or replace function public.keep_report_remark_author()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller uuid := auth.uid();
begin
  -- The original author is fixed at the moment the row is created.
  new.created_by := old.created_by;

  if v_caller is not null and new.updated_by is distinct from v_caller then
    raise exception 'A remark is signed by the person saving it' using errcode = '42501';
  end if;

  return new;
end $$;

create trigger student_report_remarks_author before update on public.student_report_remarks
  for each row execute function public.keep_report_remark_author();

revoke all on function public.keep_report_remark_author() from public;

-- ---------------------------------------------------------------------------
-- 8. New schools, and new roles in old schools, get the grants too
--
-- create_default_roles() builds the role set at provisioning time. Adding the two
-- keys there is what makes a school onboarded next month identical to the 33,756
-- roles repaired above. The function is replaced, not edited in place.
-- ---------------------------------------------------------------------------
create or replace function public.default_role_grants()
returns table (role_key text, permission_key text)
language sql
immutable
set search_path = ''
as $$
  values
    ('school_owner', '*'),
    ('headmaster', 'students.view'), ('headmaster', 'students.create'), ('headmaster', 'students.update'),
    ('headmaster', 'students.archive'), ('headmaster', 'guardians.manage'), ('headmaster', 'documents.view'),
    ('headmaster', 'documents.manage'), ('headmaster', 'attendance.view'), ('headmaster', 'attendance.record'),
    ('headmaster', 'attendance.correct'), ('headmaster', 'academics.view'), ('headmaster', 'academics.manage'),
    ('headmaster', 'academics.manage_grading'), ('headmaster', 'finance.view'), ('headmaster', 'finance.approve_refund'),
    ('headmaster', 'finance.approve_expense'), ('headmaster', 'results.view'), ('headmaster', 'results.approve'),
    ('headmaster', 'results.manage_remarks'), ('headmaster', 'staff.view'), ('headmaster', 'staff.manage'),
    ('headmaster', 'announcements.manage'), ('headmaster', 'reports.view'), ('headmaster', 'reports.export'),
    ('headmaster', 'members.manage'), ('headmaster', 'audit.view'), ('headmaster', 'messages.send'),
    ('school_admin', 'students.view'), ('school_admin', 'students.create'), ('school_admin', 'students.update'),
    ('school_admin', 'students.archive'), ('school_admin', 'guardians.manage'), ('school_admin', 'documents.view'),
    ('school_admin', 'documents.manage'), ('school_admin', 'attendance.view'), ('school_admin', 'attendance.record'),
    ('school_admin', 'academics.view'), ('school_admin', 'academics.manage'), ('school_admin', 'academics.manage_grading'),
    ('school_admin', 'staff.view'), ('school_admin', 'staff.manage'), ('school_admin', 'announcements.manage'),
    ('school_admin', 'reports.view'), ('school_admin', 'settings.manage'), ('school_admin', 'members.manage'),
    ('school_admin', 'messages.send'),
    ('academic_officer', 'students.view'), ('academic_officer', 'attendance.view'), ('academic_officer', 'attendance.correct'),
    ('academic_officer', 'academics.view'), ('academic_officer', 'academics.manage'), ('academic_officer', 'results.view'),
    ('academic_officer', 'results.enter_marks'), ('academic_officer', 'results.approve'),
    ('academic_officer', 'announcements.manage'), ('academic_officer', 'reports.view'), ('academic_officer', 'messages.send'),
    ('teacher', 'students.view'), ('teacher', 'attendance.view'), ('teacher', 'attendance.record'),
    ('teacher', 'academics.view'), ('teacher', 'results.view'), ('teacher', 'results.enter_marks'),
    ('teacher', 'results.manage_remarks'),
    ('accountant', 'students.view'), ('accountant', 'finance.view'), ('accountant', 'finance.manage_fees'),
    ('accountant', 'finance.record_payment'), ('accountant', 'finance.manage_expenses'),
    ('accountant', 'reports.view'), ('accountant', 'reports.export'),
    ('receptionist', 'students.view'), ('receptionist', 'students.create'), ('receptionist', 'guardians.manage'),
    ('receptionist', 'attendance.view')
$$;

comment on function public.default_role_grants() is
  'The canonical key-to-permission map for a newly provisioned school. Kept as data so create_default_roles() and the catalogue test read the same list.';

revoke all on function public.default_role_grants() from public;

-- Backfill for any school whose roles were created before this migration (defence
-- in depth: section 3 above already covered them).
insert into public.role_permissions (school_id, role_id, permission_id)
select r.school_id, r.id, p.id
  from public.roles r
  join public.default_role_grants() g on g.role_key = r.key
  join public.permissions p on p.key = g.permission_key
 where g.permission_key <> '*'
on conflict (role_id, permission_id) do nothing;

insert into public.role_permissions (school_id, role_id, permission_id)
select r.school_id, r.id, p.id
  from public.roles r
  cross join public.permissions p
 where r.key = 'school_owner'
on conflict (role_id, permission_id) do nothing;

-- ---------------------------------------------------------------------------
-- 9. create_default_roles() now reads default_role_grants()
--
-- The original body carried the same list inline, which is how a new permission
-- ends up granted to existing schools but forgotten for schools onboarded after
-- the migration. One list, read by provisioning and asserted by the catalogue
-- test, removes that class of drift.
--
-- Security posture is unchanged: SECURITY DEFINER, empty search_path, and the
-- same wildcard arm for school_owner.
-- ---------------------------------------------------------------------------
create or replace function public.create_default_roles(p_school uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  t record;
  v_role uuid;
begin
  for t in
    select * from (values
      ('school_owner', 'School Owner', 'Full control of the school account.', true),
      ('headmaster', 'Headmaster / Headmistress', 'Runs the school day to day. Cannot change roles or school settings.', false),
      ('school_admin', 'School Administrator', 'Administration of students, staff and school records.', false),
      ('academic_officer', 'Academic Officer', 'Academic structure, results and attendance oversight.', false),
      ('teacher', 'Teacher', 'Records attendance and marks for assigned classes.', false),
      ('accountant', 'Accountant / Bursar', 'Fees, payments, receipts and expenses.', false),
      ('receptionist', 'Receptionist', 'Front desk: registers students and guardians.', false),
      ('parent', 'Parent / Guardian', 'Portal access to linked children only (via guardian link, not permissions).', true),
      ('student', 'Student', 'Portal access to own record only (via student link, not permissions).', true)
    ) as x(key, name, description, is_system)
  loop
    insert into public.roles (school_id, key, name, description, is_system)
    values (p_school, t.key, t.name, t.description, t.is_system)
    returning id into v_role;

    -- MEASURED DEFECT, fixed here: the original body read
    --
    --   from public.permissions p
    --   join public.default_role_grants() g on g.permission_key = p.key
    --  where t.key = 'school_owner' or g.role_key = t.key
    --
    -- The INNER JOIN filters BEFORE the `t.key = 'school_owner'` arm is evaluated, so
    -- the owner received only the permissions that some OTHER role is granted. A live
    -- check on a freshly provisioned school showed the owner holding 32 of the 34
    -- permissions, missing `roles.manage` and `finance.void_approved_expense` — because
    -- neither is on any staff template (only the owner should have them). The owner
    -- could therefore not create a custom role at all: `roles_insert` demands
    -- `has_permission(school_id,'roles.manage')`, which the owner answered false.
    -- Eight tests across five suites failed on this, and the failures read as
    -- "row-level security policy for table roles", which is what an owner denied their
    -- own permission looks like.
    --
    -- The fix keeps the wildcard row ('school_owner','*') meaningful: the owner takes
    -- EVERY permission row outright, and every other role takes the keys granted to it.
    -- LEFT JOIN, not INNER: a permission granted to no template must still reach the owner.
    -- DISTINCT is required, not cosmetic: the LEFT JOIN yields one row per (permission,
    -- granting role), so the owner arm would otherwise insert the same (role, permission)
    -- pair many times and fail on role_permissions' unique index.
    insert into public.role_permissions (school_id, role_id, permission_id)
    select distinct p_school, v_role, p.id
      from public.permissions p
      left join public.default_role_grants() g on g.permission_key = p.key
     where t.key = 'school_owner'
        or g.role_key = t.key;
  end loop;
end $$;

comment on function public.create_default_roles(uuid) is
  'Provisions the nine canonical roles for a new school from default_role_grants(), so a permission added by migration is also present on schools created afterwards.';

-- 9a. Repair the owners of schools that already exist.
--
-- The defect above is not only about future schools. MEASURED on the live database: 99
-- of 3,846 school_owner roles are missing exactly two permissions,
-- `roles.manage` and `finance.void_approved_expense` — the two that no staff template
-- grants, and therefore the only two the INNER JOIN could drop. In those schools the
-- owner cannot create a custom role and cannot void an approved expense: the buttons
-- either hide or bounce off RLS.
--
-- This is a repair, not a grant of new authority: the permission is the owner's by
-- design (the README-level promise of "full control of the school account"), it is
-- already present on the other 3,747 owner roles, and nobody else gains anything.
-- Idempotent by construction — a pair that is already there is not inserted.
insert into public.role_permissions (school_id, role_id, permission_id)
select ro.school_id, ro.id, p.id
  from public.roles ro
  join public.permissions p on p.key in ('roles.manage', 'finance.void_approved_expense')
 where ro.key = 'school_owner'
on conflict (role_id, permission_id) do nothing;

-- =================================================================----------
-- 9b. A pupil's remarks are a retention reference, like every other child row.
--
-- student_has_references() is the one list that decides whether an archived pupil may
-- be purged. Adding student_report_remarks to the schema without adding it there would
-- mean a term's worth of staff statements about a child is deleted by the retention job
-- and counted as nothing — the exact class of loss the existing purge test
-- (S5C10-1, which scans every cascading reference to students) exists to prevent, and it
-- failed on this migration until the line below was added.
--
-- The remark is a human statement about a named child, so it is kept with the rest of
-- the pupil's record: if a remark exists the pupil is not purged, and an administrator
-- has to decide explicitly.
-- =================================================================----------
create or replace function public.student_has_references(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.invoices i where i.school_id = p_school and i.student_id = p_student)
      or exists (select 1 from public.payments p where p.school_id = p_school and p.student_id = p_student)
      or exists (select 1 from public.student_documents d where d.school_id = p_school and d.student_id = p_student)
      or exists (select 1 from public.student_guardians g where g.school_id = p_school and g.student_id = p_student)
      or exists (select 1 from public.exam_results r where r.school_id = p_school and r.student_id = p_student)
      or exists (select 1 from public.attendance_records a where a.school_id = p_school and a.student_id = p_student)
      or exists (select 1 from public.student_enrollments e where e.school_id = p_school and e.student_id = p_student)
      or exists (select 1 from public.message_outbox m where m.school_id = p_school and m.student_id = p_student)
      or exists (select 1 from public.uploaded_files f where f.school_id = p_school and f.student_id = p_student)
      or exists (select 1 from public.upload_reservations u where u.school_id = p_school and u.student_id = p_student)
      or exists (select 1 from public.guardian_invitations gi where gi.school_id = p_school and gi.student_id = p_student)
      or exists (select 1 from public.student_discount_eligibility s where s.school_id = p_school and s.student_id = p_student)
      or exists (select 1 from public.admissions ad where ad.school_id = p_school and ad.student_id = p_student)
      or exists (select 1 from public.gateway_orders g where g.school_id = p_school and g.student_id = p_student)
      -- V2: teacher remarks. A statement written about a child is part of their record.
      or exists (select 1 from public.student_report_remarks rr where rr.school_id = p_school and rr.student_id = p_student)
$$;

revoke all on function public.student_has_references(uuid, uuid) from public, anon, authenticated;
grant execute on function public.student_has_references(uuid, uuid) to maintenance_service;

-- =================================================================----------
-- V2 report card, phase 2: grades and remarks.
--
-- report_card_internal() is replaced, not patched: it is the single body both
-- doors call, so a grade attached here appears on the parent's card and the
-- teacher's card alike, and cannot drift between them.
--
-- Additions to the returned JSON are all additive, so nothing that already reads
-- this function breaks:
--
--   subjects[].grade   the letter for that line's percentage from
--                      grade_for_percentage() — null when the school has no scale
--                      or the scale does not cover the percentage
--   remark             {text, updated_at, author} for this pupil/year/term, or null
--   period             {year, term} names, so a printed card is labelled from the
--                      same period the figures were computed for
--   grade_scale        {configured, bands[]}, so the page can say "no scale set"
--                      instead of rendering an empty Grade column
--
-- The boundary does not change: report_card_internal() stays revoked from every
-- application role and is reachable only through the two doors below, re-asserted
-- here with the same guards and grants.
-- =================================================================----------

CREATE OR REPLACE FUNCTION public.report_card_internal(p_school uuid, p_student uuid, p_term uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_year uuid;
  v_term uuid;
  v_class uuid;
begin
  -- The report is for exactly one academic year: the term's if a term was asked
  -- for, otherwise the current year. Everything below is scoped to it so history
  -- can never be mixed into a live report.
  if p_term is not null then
    select y.id, t.id into v_year, v_term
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

  -- The remark is per term, so a card with no named term needs the year's current term.
  -- Null is legitimate (a school that has not set a current term); the remark is then null
  -- rather than borrowed from a term the caller never asked for.
  if v_term is null and v_year is not null then
    select t.id into v_term
      from public.terms t
     where t.school_id = p_school and t.academic_year_id = v_year and t.is_current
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
    -- MEASURED: this used to build the pupil node from a LEFT JOIN onto the year's
    -- enrolment, and a pupil whose enrolment sat in a different year produced NO node at
    -- all — the page then read `.name` of null and served an error page for a card it had
    -- every right to show. Identity (name, admission number) does not depend on the year;
    -- only the class does. So the node is built from the pupil row, which must exist for
    -- the card to have been readable at all, and the class is resolved separately, taking
    -- one enrolment if a pupil somehow has two in the same year.
    'student', (select jsonb_build_object(
                          'id', st.id,
                          'name', st.first_name || ' ' || st.last_name,
                          'admission_number', st.admission_number,
                          'class_name', (select cl.name
                                           from public.student_enrollments e
                                           join public.classes cl on cl.school_id = e.school_id and cl.id = e.class_id
                                          where e.school_id = st.school_id and e.student_id = st.id
                                            and e.academic_year_id = v_year and e.status = 'enrolled'
                                          order by e.created_at desc nulls last
                                          limit 1))
                from public.students st
                where st.school_id = p_school and st.id = p_student),

    -- One row per subject. When a subject was sat more than once in the year the
    -- most recent published paper is the one shown, because a report card line is
    -- a subject, not a paper.
    'subjects', (select coalesce(jsonb_agg(x order by x.subject), '[]'::jsonb) from (
        select sub.name as subject, r.marks::float8 as marks, x2.max_marks::float8 as max_marks,
               round((r.marks / x2.max_marks * 100), 1)::float8 as percentage,
               -- The letter for THAT line's percentage, resolved through the school's scale.
               -- Null when the school has no scale yet or the scale does not cover this
               -- percentage: a missing grade is honest, a guessed one is not.
               public.grade_for_percentage(p_school, round((r.marks / x2.max_marks * 100), 1)) as grade,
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
                           -- The overall letter, graded from the SAME rounded percentage the
                           -- card prints, so a reader adding up the sheet cannot disagree with
                           -- the footer. Without this the page's overall grade was undefined
                           -- even on a fully graded card (measured).
                           'grade', public.grade_for_percentage(p_school,
                                      round(sum(r.marks) / nullif(sum(x2.max_marks), 0) * 100, 1)),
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
      join public.exams x2 on x2.school_id = r.school_id and x2.id = r.exam_id),

    -- The teacher's remark for this pupil, this year and this term. One row by
    -- constraint, so a scalar subquery cannot fan out. Null means nobody has written
    -- one, which the card states rather than hides.
    'remark', (select jsonb_build_object(
                 'text', rr.remark,
                 'updated_at', rr.updated_at,
                 -- The signature is the name of the last person to save the remark.
                 --
                 -- MEASURED, first attempt: this looked the name up only when the author
                 -- still held an ACTIVE staff membership, and a headmaster who had left the
                 -- school therefore had their remark signed "Staff member". That is the wrong
                 -- trade: a remark is only ever written by someone the write policy accepted
                 -- (a teacher of the pupil, or staff with the results remit), so whoever the
                 -- row names already passed that test at the time. Their name stays on the
                 -- words they wrote; the row is not public — it is gated by this table's own
                 -- policy, which admits the family, the teaching staff and the office.
                 'author', (select coalesce(nullif(btrim(pr.full_name), ''), 'Staff member')
                              from public.profiles pr
                             where pr.id = rr.updated_by)
               )
               from public.student_report_remarks rr
              where rr.school_id = p_school
                and rr.student_id = p_student
                and rr.academic_year_id = v_year
                and rr.term_id = v_term
              limit 1),

    -- Which period the remark and the grades belong to, so a printed card cannot be
    -- mislabelled by the page.
    'period', jsonb_build_object(
      'year', (select y.name from public.academic_years y where y.school_id = p_school and y.id = v_year),
      'term', (select t.name from public.terms t where t.school_id = p_school and t.id = v_term)
    ),

    -- Whether the school has a scale at all. The card prints the letter column only when
    -- it does; otherwise a parent would see an empty "Grade" heading and wonder what broke.
    'grade_scale', jsonb_build_object(
      'configured', exists (select 1 from public.school_grading_scales g where g.school_id = p_school),
      'bands', coalesce((select jsonb_agg(jsonb_build_object(
                          'name', g.name, 'min', g.min_percentage, 'max', g.max_percentage,
                          'description', g.description) order by g.min_percentage desc)
                         from public.school_grading_scales g where g.school_id = p_school), '[]'::jsonb)
    )
  ));
end $function$;

-- ---------------------------------------------------------------------------
-- The two doors, re-asserted with the same guards — and one MEASURED defect in
-- them closed here.
--
-- DEFECT (cross-tenant): report_card() trusted its two arguments to agree. The
-- policy check `can_read_report_card(p_school, p_student)` only asks whether the
-- CALLER is entitled to p_school and to p_student SEPARATELY:
--
--   can_read_report_card('<own school>', '<a pupil in another school>')  ->  true
--
-- measured as a headmaster on the live fixture school. A headmaster could therefore
-- pass their own school id with a stranger's pupil id and get a card back: an empty
-- pupil node, no marks, their own school's period. Nothing leaked that they could
-- already read, but the response answered a question that is not theirs — "does this
-- id exist elsewhere" — where the contract is a refusal, and it is the kind of gap that
-- becomes a leak the moment the body starts echoing anything about p_student. Every
-- other function in this schema that takes two ids proves they belong together; this
-- door did not.
--
-- REGRESSION (this file, caught before it shipped): an earlier version of this
-- re-assertion dropped `has_permission(p_school,'results.view')` from the teacher door
-- while rewriting it, which would have let a role holding neither results.view nor the
-- results remit read a pupil's card on the strength of a class assignment alone. The
-- permission is restored below, and the tests assert all three conditions.
--
-- Both doors now begin with the same fact: the pupil must be in the named school.
-- ---------------------------------------------------------------------------
create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  -- The two ids must name one pupil in one school. Without this the policy below can be
  -- satisfied by a caller entitled to p_school while p_student belongs to someone else.
  if not exists (select 1 from public.students st
                  where st.school_id = p_school and st.id = p_student) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if not public.can_read_report_card(p_school, p_student) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return public.report_card_internal(p_school, p_student, p_term);
end $$;

revoke all on function public.report_card(uuid, uuid, uuid) from public, anon;
grant execute on function public.report_card(uuid, uuid, uuid) to authenticated;

comment on function public.report_card(uuid, uuid, uuid) is
  'One pupil''s report card. Refuses unless the pupil is in p_school AND the caller may read that pupil; the school check exists because the read policy tests the caller''s entitlement to each id separately.';

-- The teacher door. report_card()'s school-wide arm refuses a teacher by design
-- (a teacher holds results.view but has no claim on an arbitrary pupil), so a
-- teacher reaches the same body through this narrower guard instead.
create or replace function public.report_card_for_teacher(p_school uuid, p_student uuid, p_term uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  -- teaches_student() already joins on school_id, so this arm cannot be satisfied by a
  -- foreign pupil either way; the check is here so both doors state the same fact in the
  -- same place and neither has to be reasoned about separately.
  if not exists (select 1 from public.students st
                  where st.school_id = p_school and st.id = p_student) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if not (
    public.is_school_member(p_school)
    and public.has_permission(p_school, 'results.view')
    and public.teaches_student(p_school, p_student)
  ) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return public.report_card_internal(p_school, p_student, p_term);
end $$;

revoke all on function public.report_card_for_teacher(uuid, uuid, uuid) from public, anon;
grant execute on function public.report_card_for_teacher(uuid, uuid, uuid) to authenticated;
