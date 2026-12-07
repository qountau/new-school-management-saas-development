-- Section 6, cycle 16 — the finance screen costs seconds at the plan ceiling
--
-- MEASURED on a disposable database, as the app role `authenticated` so row
-- level security applies, statements warm, tables ANALYZEd first:
-- 6,000 invoices, 2,000 payments, 2,000 allocations, 2,000 pupils, and a
-- `school_admin` who really does hold finance.view (checked with
-- has_permission, not assumed from the role name).
--
--   dashboard finance block                     6,962 ms
--   finance page "top 6 debtors"                6,485 ms
--   finance page "no invoice yet" count         3,856 ms
--   invoice_balances view, one aggregate        7,101 ms
--
-- The same four statements as the table owner, where no policy applies:
-- 32 / 44 / 8 / 22 ms. About 99.5% of the time was the POLICY, not the data.
--
-- Where it went (EXPLAIN ANALYZE): the view's LATERAL aggregates are joined
-- under the caller's policies, and each money policy called a chain of
-- SECURITY DEFINER helpers once per candidate row:
--   invoices_select            can_view_student_finance -> has_permission
--   payment_allocations_select can_view_payment -> can_view_student_finance
--   payments_select            can_view_student_finance (again)
--   financial_adjustments_sel  can_view_invoice -> can_view_student_finance
-- has_permission is the expensive one: it re-reads school_memberships,
-- membership_roles, role_permissions and permissions on every call, and ran
-- once per row on four tables at once — 522,438 buffer hits for one card.
--
-- The fix is cycle 11's, applied to money: state the rule ONCE in a function
-- that takes NO row-derived argument, so the planner evaluates it once per
-- statement (hashed subplan, loops=1) and the per-row test is a probe.
--   finance_scope()  - the pupils whose MONEY the caller may see
--   invoice_scope()  - the invoices the caller may see
--
-- DELIBERATELY NOT TOUCHED: is_guardian_of and is_own_student. The tidy-up
-- would have been to re-express both over visible_student_scope(), and it would
-- have been a privilege escalation: that scope also contains the TEACHER
-- branch, so a teacher would have gained guardian-level access to attendance
-- (20260101000007:66), exam results (20260101000011:88), student rows
-- (20260101000005:226) and uploaded documents (20260101000014:81). Caught by
-- reading the callers first. is_guardian_of also does not require an active
-- school, unlike visible_student_scope — another difference kept.
--
-- PRESERVED BRANCH BY BRANCH from the live definitions:
--   can_view_student_finance(s,st) = has_permission(s,'finance.view')
--                                    or is_guardian_of(s,st)
--   can_view_invoice(s,i)  = can_view_student_finance(s, i.student_id) on an
--                            existing row of that school
--   can_view_payment(s,p)  = can_view_student_finance(s, p.student_id) likewise
--   has_permission(s,k)    = is_school_member(s) and a held role grants k
-- The three old helpers keep their signatures and answers; six other policies
-- still call them. They simply leave the hot path.

-- 1. finance_scope(): the pupils whose money the caller may see.
create or replace function public.finance_scope()
returns table (school_id uuid, student_id uuid, all_students boolean)
language sql stable security definer set search_path = '' as $$
  with me as (
    select m.school_id, m.id as membership_id
    from public.school_memberships m
    join public.schools sc on sc.id = m.school_id
    where m.user_id = auth.uid() and m.status = 'active' and sc.status = 'active'
  ), rights as (
    select me.school_id,
      exists (
        select 1
        from public.membership_roles mr
        join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
        join public.permissions pm on pm.id = rp.permission_id
        where mr.membership_id = me.membership_id and pm.key = 'finance.view'
      ) as holds_finance_view
    from me
  )
  select r.school_id, null::uuid, true
  from rights r
  where r.holds_finance_view
  union all
  select sg.school_id, sg.student_id, false
  from rights r
  join public.student_guardians sg on sg.school_id = r.school_id and sg.active
  join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
  where g.user_id = auth.uid()
$$;

revoke all on function public.finance_scope() from public, anon;
grant execute on function public.finance_scope() to authenticated;

-- 2. invoice_scope(): the invoices the caller may see.
create or replace function public.invoice_scope()
returns table (school_id uuid, invoice_id uuid)
language sql stable security definer set search_path = '' as $$
  select i.school_id, i.id
  from public.invoices i
  where exists (
    select 1 from public.finance_scope() f
    where f.school_id = i.school_id
      and (f.all_students or f.student_id = i.student_id)
  )
$$;

revoke all on function public.invoice_scope() from public, anon;
grant execute on function public.invoice_scope() to authenticated;

-- 3. The policies. Redundant disjuncts are dropped where they are implied: a
-- finance.view holder gets every pupil from the scope's first branch, and
-- can_view_student_finance itself began with that same test. manage_fees stays
-- on student_scholarships, where it is a genuinely separate grant.

drop policy if exists invoices_select on public.invoices;
create policy invoices_select on public.invoices for select to authenticated
  using (
    exists (
      select 1 from public.finance_scope() f
      where f.school_id = invoices.school_id
        and (f.all_students or f.student_id = invoices.student_id)
    )
  );

drop policy if exists payments_select on public.payments;
create policy payments_select on public.payments for select to authenticated
  using (
    exists (
      select 1 from public.finance_scope() f
      where f.school_id = payments.school_id
        and (f.all_students or f.student_id = payments.student_id)
    )
  );

drop policy if exists gateway_orders_select on public.gateway_orders;
create policy gateway_orders_select on public.gateway_orders for select to authenticated
  using (
    exists (
      select 1 from public.finance_scope() f
      where f.school_id = gateway_orders.school_id
        and (f.all_students or f.student_id = gateway_orders.student_id)
    )
  );

drop policy if exists payment_allocations_select on public.payment_allocations;
create policy payment_allocations_select on public.payment_allocations for select to authenticated
  using (
    exists (
      select 1 from public.payments p
      join public.finance_scope() f on f.school_id = p.school_id
      where p.school_id = payment_allocations.school_id
        and p.id = payment_allocations.payment_id
        and (f.all_students or f.student_id = p.student_id)
    )
  );

drop policy if exists payment_reversals_select on public.payment_reversals;
create policy payment_reversals_select on public.payment_reversals for select to authenticated
  using (
    exists (
      select 1 from public.payments p
      join public.finance_scope() f on f.school_id = p.school_id
      where p.school_id = payment_reversals.school_id
        and p.id = payment_reversals.payment_id
        and (f.all_students or f.student_id = p.student_id)
    )
  );

drop policy if exists receipts_select on public.receipts;
create policy receipts_select on public.receipts for select to authenticated
  using (
    exists (
      select 1 from public.payments p
      join public.finance_scope() f on f.school_id = p.school_id
      where p.school_id = receipts.school_id
        and p.id = receipts.payment_id
        and (f.all_students or f.student_id = p.student_id)
    )
  );

drop policy if exists financial_adjustments_select on public.financial_adjustments;
create policy financial_adjustments_select on public.financial_adjustments for select to authenticated
  using (
    exists (
      select 1 from public.invoice_scope() v
      where v.school_id = financial_adjustments.school_id
        and v.invoice_id = financial_adjustments.invoice_id
    )
  );

drop policy if exists invoice_items_select on public.invoice_items;
create policy invoice_items_select on public.invoice_items for select to authenticated
  using (
    exists (
      select 1 from public.invoice_scope() v
      where v.school_id = invoice_items.school_id
        and v.invoice_id = invoice_items.invoice_id
    )
  );

drop policy if exists installment_schedules_read on public.installment_schedules;
create policy installment_schedules_read on public.installment_schedules for select to authenticated
  using (
    exists (
      select 1 from public.invoice_scope() v
      where v.school_id = installment_schedules.school_id
        and v.invoice_id = installment_schedules.invoice_id
    )
  );

drop policy if exists invoice_fee_snapshots_read on public.invoice_fee_snapshots;
create policy invoice_fee_snapshots_read on public.invoice_fee_snapshots for select to authenticated
  using (
    exists (
      select 1 from public.invoice_scope() v
      where v.school_id = invoice_fee_snapshots.school_id
        and v.invoice_id = invoice_fee_snapshots.invoice_id
    )
  );

drop policy if exists student_scholarships_read on public.student_scholarships;
create policy student_scholarships_read on public.student_scholarships for select to authenticated
  using (
    exists (
      select 1 from public.finance_scope() f
      where f.school_id = student_scholarships.school_id
        and (f.all_students or f.student_id = student_scholarships.student_id)
    )
    or public.has_permission(student_scholarships.school_id, 'finance.manage_fees')
  );
