-- ============================================================================
-- S4-06, the accountant half — a bursar sees the pupils they are billing
--
-- The owner's rule: a headmaster/admin sees every pupil, a teacher sees the
-- pupils of the classes they are assigned to, and an accountant ("bursar") sees
-- only the pupils who have a financial record. A bursar who ALSO teaches is
-- scoped by their classes, not by the ledger. A pupil with no financial record
-- is not theirs to open at all — the pupil page returns "not found", a 404, not
-- "forbidden", because to that office the pupil does not exist yet.
--
-- THE KEY IS THE ROLE, NOT THE PERMISSION. Measured on a seeded school
-- (`bool_or` over membership_roles -> role_permissions -> permissions):
--
--   role              finance.view  students.view  record_payment
--   accountant              t             t               t      <- the bursar
--   headmaster              t             t               f
--   school_admin            t             t               t
--   school_owner            t             t               t
--   academic_officer        f             t               f
--   receptionist            f             t               f
--   teacher                 f             t               f
--
-- Every leadership role holds `finance.view` too, so a rule keyed on that
-- permission would narrow the headmaster and the school owner to billed pupils.
-- The rule keys on the role key `accountant`, which is the bursar in this
-- schema — there is no `bursar` role key (the browser acceptance fixtures call
-- that identity "the bursar"). `bursar` is matched as well so a school that
-- renames the key cannot silently escape the rule.
--
-- TWO INDEPENDENT FLAGS, NOT ONE. `teaching_only` is left byte-for-byte as it
-- was (cycle 4, 20261203000095): a teacher whose only staff role is `teacher`.
-- The bursar is a SECOND flag, `bursar_scoped`: an accountant who holds no
-- leadership role. Keeping them independent is what makes the awkward cases
-- fall out correctly instead of falling between the two rules:
--
--   plain teacher            teaching_only=t, bursar_scoped=f  -> own classes
--   plain accountant         teaching_only=f, bursar_scoped=t  -> the ledger
--   accountant who teaches   teaching_only=f, bursar_scoped=t  -> own classes
--   headmaster who teaches   teaching_only=f, bursar_scoped=f  -> whole school
--   accountant + headmaster  teaching_only=f, bursar_scoped=f  -> whole school
--
-- The third line is the one a single flag gets wrong. A first draft of this
-- migration reused the old `is_teaching_only` carve-out (which lists
-- `accountant` among the "answers for the whole school" roles), so an accountant
-- who also held `teacher` was neither teaching-only nor a plain bursar, matched
-- no branch but the school-wide one, and saw every pupil in the school — the
-- test file's S6C20-10 caught it. Leadership still wins the tie, deliberately:
-- an accountant who is also the headmaster answers for the whole school.
--
-- WHAT DOES NOT CHANGE. A bursar keeps `students.view`, keeps the finance
-- dashboard, the invoice list, the balances list, the payment pickers, payment
-- recording and the CSV exports. What they lose is the right to open a pupil who
-- has no invoice, no payment and no fee record.
--
-- THE TWO BOUNDARIES MUST AGREE. `visible_student_scope()` decides which PUPILS
-- are readable; `finance_scope()` decides which pupils' MONEY is readable. They
-- are separate on purpose (see 20261203000139), and every finance screen joins
-- the two:
--
--     from public.invoice_balances b join public.students s on ...
--
-- That is an INNER join. Narrowing the pupils alone would leave an invoice or a
-- payment readable while its payer's name was not — a list with a blank name, a
-- count that does not match the rows beneath it, or a link to a 404. So the
-- money boundary is narrowed to the same set, by the same predicate
-- (`bursar_ledger`), in this same migration. Measured before and after on a
-- three-pupil school (one pupil with an invoice, one with an invoice and a
-- payment, one with neither), as the app role:
--
--   before, accountant     students=3 invoices=2 named=2 payments=1 named=1
--   after,  accountant     students=2 invoices=2 named=2 payments=1 named=1
--
-- Every money row still resolves its name, and the pupil who is nobody's
-- financial business is gone. Tests S6C20-6 and S6C20-7 assert exactly that.
--
-- CHICKEN AND EGG, checked before narrowing:
--   * invoice generation iterates the class server-side inside a SECURITY
--     DEFINER function (generate_invoices_core / generate_term_invoices_core)
--     and /finance/fees posts no pupil at all.
--   * recording a payment goes through SECURITY DEFINER RPCs; `payments` and
--     `invoices` have SELECT policies only, so no write path can be blocked by a
--     narrower SELECT rule.
--   * INSERT ... RETURNING on `students` answers to students_insert, a
--     permission test, not a visibility one — admitting a pupil still works.
--   * unmatched (parked) payments read the pupil through a LEFT JOIN and the app
--     already renders a null name, so reconciling money is not blocked.
--
-- A SCHOOL WITH NO LEDGER. The bursar branch enumerates from the money tables,
-- so a school that has never raised an invoice would answer "no pupils" to the
-- office that owns the register — a worse defect than the one this fixes. While
-- the school has no invoice and no payment, a bursar keeps the school-wide row,
-- and only then (S6C20-12).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The ledger predicate, in ONE place, used by both scopes.
--
-- "Active invoice, fee record, or payment history":
--   * an invoice in any state — a voided bill is still a bill this office raised
--     and may have to explain, and the voided invoice stays in the list the
--     bursar is looking at, so its pupil must stay too;
--   * a payment in any state — a reversed payment is history, and the reversal
--     is itself a finance record;
--   * a fee line (`fee_item_charges`, written when an invoice is generated);
--   * a scholarship or discount award.
--
-- This is a SECURITY DEFINER helper that takes a school id and does NOT check
-- that the caller belongs to it, so execute is revoked from `authenticated` as
-- well as `public`: it is reachable only from the two scope functions, which run
-- as the owner and apply the membership gate themselves. Granting it to
-- authenticated would let any signed-in user enumerate another school's billed
-- pupils.
-- ---------------------------------------------------------------------------
create or replace function public.bursar_ledger(p_school uuid)
returns table (school_id uuid, student_id uuid)
language sql stable security definer set search_path = '' as $$
  select i.school_id, i.student_id from public.invoices i where i.school_id = p_school
  union
  select p.school_id, p.student_id from public.payments p where p.school_id = p_school
  union
  select c.school_id, c.student_id from public.fee_item_charges c where c.school_id = p_school
  union
  select s.school_id, s.student_id from public.student_scholarships s where s.school_id = p_school
$$;

revoke all on function public.bursar_ledger(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. The pupil scope. One new flag, two new branches, and a gate on the
--    school-wide branch.
--
-- The function still takes no argument, so the planner evaluates it once per
-- statement (cycle 11). The bursar branch enumerates from the ledger and joins,
-- exactly as finance_scope does, rather than asking a question per pupil.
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
      -- UNCHANGED (cycle 4): a teacher whose only staff role is `teacher`
      exists (select 1 from my_roles where key = 'teacher')
        and not exists (
          select 1 from my_roles
          where key in ('school_owner','headmaster','school_admin','academic_officer','accountant','receptionist')
        ) as teaching_only,
      -- S4-06: the bursar, and only the bursar. Leadership is excluded so the
      -- headmaster and the owner keep the school-wide view they already had;
      -- `teacher` is NOT excluded, because a bursar who teaches is scoped by
      -- their classes below.
      exists (select 1 from my_roles where key in ('accountant', 'bursar'))
        and not exists (
          select 1 from my_roles
          where key in ('school_owner','headmaster','school_admin','academic_officer','receptionist')
        ) as bursar_scoped,
      exists (select 1 from my_roles where key = 'teacher') as teaches,
      exists (
        select 1
        from public.membership_roles mr
        join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
        join public.permissions pm on pm.id = rp.permission_id
        where mr.membership_id = me.membership_id and pm.key = 'students.view'
      ) as can_view_all,
      -- Does this school have any fee ledger at all? Two index-backed probes,
      -- not a call to bursar_ledger: this runs once per statement and must stay
      -- cheap on a school with thousands of pupils.
      exists (select 1 from public.invoices i where i.school_id = me.school_id)
        or exists (select 1 from public.payments p where p.school_id = me.school_id) as school_has_ledger
    from me
  )
  -- a school-wide reader: the whole school, named once
  select f.school_id, null::uuid, true
  from flags f
  where f.can_view_all
    and not f.teaching_only
    and (not f.bursar_scoped or not f.school_has_ledger)
  union all
  -- the bursar: the pupils with a financial record, and nobody else
  select distinct f.school_id, x.student_id, false
  from flags f
  join public.bursar_ledger(f.school_id) x on true
  where f.bursar_scoped and f.can_view_all and not f.teaches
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
  -- a teacher of a class the child was enrolled in — and a BURSAR who teaches
  select e.school_id, e.student_id, false
  from flags f
  join public.teacher_assignments ta on ta.school_id = f.school_id and ta.membership_id = f.membership_id
  join public.student_enrollments e
    on e.school_id = ta.school_id
   and e.class_id = ta.class_id
   and e.academic_year_id = ta.academic_year_id
   and (ta.stream_id is null or e.stream_id = ta.stream_id)
  where (f.teaching_only or (f.bursar_scoped and f.teaches))
    and e.status in ('enrolled', 'promoted', 'repeated', 'completed')
$$;

revoke all on function public.visible_student_scope() from public, anon;
grant execute on function public.visible_student_scope() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The money scope. A bursar's money boundary is the SAME set as their pupil
--    boundary, so every `join public.students` on a finance screen resolves.
--
-- A school-wide reader (including leadership) is untouched. A guardian's branch
-- is untouched. The bursar is enumerated from the ledger instead of being handed
-- the school, and a bursar who teaches is further limited to their own classes —
-- otherwise their invoice list would name pupils they are no longer allowed to
-- open.
--
-- No money policy needs rewriting: invoices_select, payments_select,
-- gateway_orders_select, payment_allocations_select, receipts_select,
-- payment_reversals_select, student_scholarships_read and everything built on
-- invoice_scope() ask `all_students or student_id = ...`, so they follow this
-- body automatically.
-- ---------------------------------------------------------------------------
create or replace function public.finance_scope()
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
  ), rights as (
    select me.school_id, me.membership_id,
      exists (
        select 1
        from public.membership_roles mr
        join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
        join public.permissions pm on pm.id = rp.permission_id
        where mr.membership_id = me.membership_id and pm.key = 'finance.view'
      ) as holds_finance_view,
      -- the same two flags visible_student_scope computes, kept identical
      exists (select 1 from my_roles where key in ('accountant', 'bursar'))
        and not exists (
          select 1 from my_roles
          where key in ('school_owner','headmaster','school_admin','academic_officer','receptionist')
        ) as bursar_scoped,
      exists (select 1 from my_roles where key = 'teacher') as teaches,
      exists (select 1 from public.invoices i where i.school_id = me.school_id)
        or exists (select 1 from public.payments p where p.school_id = me.school_id) as school_has_ledger
    from me
  )
  -- a finance reader who answers for the whole school
  select r.school_id, null::uuid, true
  from rights r
  where r.holds_finance_view
    and (not r.bursar_scoped or not r.school_has_ledger)
  union all
  -- the bursar: the money of the pupils on the ledger, and no other
  select distinct r.school_id, x.student_id, false
  from rights r
  join public.bursar_ledger(r.school_id) x on true
  where r.holds_finance_view and r.bursar_scoped
    and (
      not r.teaches
      -- a bursar who teaches: only the ledger of the pupils in their classes
      or exists (
        select 1
        from public.teacher_assignments ta
        join public.student_enrollments e
          on e.school_id = ta.school_id
         and e.class_id = ta.class_id
         and e.academic_year_id = ta.academic_year_id
         and (ta.stream_id is null or e.stream_id = ta.stream_id)
        where ta.school_id = r.school_id
          and ta.membership_id = r.membership_id
          and e.student_id = x.student_id
          and e.status in ('enrolled', 'promoted', 'repeated', 'completed')
      )
    )
  union all
  -- a guardian of the child
  select sg.school_id, sg.student_id, false
  from rights r
  join public.student_guardians sg on sg.school_id = r.school_id and sg.active
  join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
  where g.user_id = auth.uid()
$$;

revoke all on function public.finance_scope() from public, anon;
grant execute on function public.finance_scope() to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Checks.
--
-- `may_view_student`, `export_visible_student_ids` and every policy built on
-- `visible_student_scope()` follow the new branches with no further edit — the
-- CSV export is the caller's scope by construction. A silent failure here is a
-- school that cannot bill or a finance screen that names nobody, so the
-- migration refuses to apply unless the shape of the rule is what was intended.
-- ---------------------------------------------------------------------------
do $$
declare
  v_scope text := pg_get_functiondef('public.visible_student_scope()'::regprocedure);
  v_finance text := pg_get_functiondef('public.finance_scope()'::regprocedure);
begin
  -- The ledger predicate must be the caller's own school-scoped set, and must
  -- not be reachable by a signed-in user directly (it does not gate on
  -- membership itself: the scopes do).
  if has_function_privilege('authenticated', 'public.bursar_ledger(uuid)', 'execute') then
    raise exception 'S4-06: bursar_ledger must not be executable by authenticated (it would enumerate another school)';
  end if;

  -- A bursar must never be handed the school-wide row while the school has a
  -- ledger; that is the whole point of the change.
  if v_scope not like '%bursar_scoped%' then
    raise exception 'S4-06: visible_student_scope does not apply the bursar rule';
  end if;
  if v_scope not like '%bursar_ledger%' then
    raise exception 'S4-06: visible_student_scope does not enumerate the ledger';
  end if;

  -- The money boundary must follow the pupil boundary, or every finance screen
  -- that joins public.students renders a blank payer name.
  if v_finance not like '%bursar_scoped%' or v_finance not like '%bursar_ledger%' then
    raise exception 'S4-06: finance_scope does not follow the bursar rule (names would blank)';
  end if;

  -- `teaching_only` must still be the cycle-4 rule: if the bursar flag had been
  -- folded into it, a headmaster who teaches would lose the school-wide view.
  if v_scope not like '%teaching_only%' then
    raise exception 'S4-06: teaching_only disappeared from the scope';
  end if;
end $$;
