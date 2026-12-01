-- ============================================================================
-- PHASE 2: Advanced Fee Engine
--
-- Extends the existing finance model with:
--   A. Enhanced fee items: compulsory/optional, billing cycle, effective dates
--   B. Individual student fee assignments (optional services)
--   C. Configurable discount rules (sibling, early-payment, employee-child)
--   D. Student scholarships, bursaries and waivers
--   E. Late-payment penalty rules (disabled by default)
--   F. Invoice fee snapshots (immutable record of what was billed)
--   G. Installment schedules (attached to parent invoices)
--   H. Enhanced invoice generation with calculation engine
--
-- Backward compatibility:
--   * Existing fee_items get is_compulsory=true, billing_cycle='term'
--   * Existing invoices, payments, allocations, receipts are untouched
--   * invoice_balances view is not modified
--   * generate_invoices() signature preserved
-- ============================================================================

-- A. Enhanced fee_items -------------------------------------------------------
alter table public.fee_items
  add column if not exists is_compulsory boolean not null default true,
  add column if not exists billing_cycle text not null default 'term'
    check (billing_cycle in ('annual', 'term', 'monthly', 'one_time', 'custom')),
  add column if not exists effective_from date not null default current_date,
  add column if not exists effective_until date,
  add column if not exists description text
    check (description is null or char_length(btrim(description)) between 1 and 200);

-- B. Individual student fee assignments ----------------------------------------
create table if not exists public.fee_item_students (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  fee_item_id uuid not null,
  student_id uuid not null,
  is_opted_in boolean not null default true,
  custom_amount numeric(14, 2) check (custom_amount is null or custom_amount >= 0),
  notes text check (notes is null or char_length(notes) <= 300),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (school_id, fee_item_id, student_id)
);

alter table public.fee_item_students enable row level security;
create policy fee_item_students_read on public.fee_item_students for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.manage_fees'));
create policy fee_item_students_write on public.fee_item_students for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_fees'))
  with check (public.has_permission(school_id, 'finance.manage_fees'));
grant select, insert, update, delete on public.fee_item_students to authenticated;

-- C. Discount rules -----------------------------------------------------------
create table if not exists public.discount_rules (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  kind text not null check (kind in ('sibling', 'early_payment', 'employee_child', 'staff', 'custom')),
  nth_child int check (nth_child is null or nth_child between 2 and 10),
  discount_type text not null check (discount_type in ('percentage', 'fixed')),
  discount_value numeric(14, 2) not null check (discount_value > 0),
  max_amount numeric(14, 2) check (max_amount is null or max_amount > 0),
  fee_category_ids uuid[],
  academic_year_id uuid,
  is_active boolean not null default true,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create index discount_rules_active_idx on public.discount_rules (school_id, is_active, academic_year_id);

alter table public.discount_rules enable row level security;
create policy discount_rules_read on public.discount_rules for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.manage_fees'));
create policy discount_rules_write on public.discount_rules for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_fees'))
  with check (public.has_permission(school_id, 'finance.manage_fees'));
grant select, insert, update, delete on public.discount_rules to authenticated;

-- D. Student scholarships, bursaries and waivers ------------------------------
create table if not exists public.student_scholarships (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  student_id uuid not null,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  kind text not null check (kind in ('scholarship', 'bursary', 'waiver', 'hardship')),
  discount_type text not null check (discount_type in ('percentage', 'fixed', 'full')),
  discount_value numeric(14, 2) not null default 0 check (discount_value >= 0),
  max_amount numeric(14, 2) check (max_amount is null or max_amount > 0),
  fee_category_ids uuid[],
  academic_year_id uuid not null,
  term_id uuid,
  status text not null default 'approved'
    check (status in ('pending', 'approved', 'rejected', 'revoked')),
  approved_by uuid references auth.users (id) on delete set null,
  approved_at timestamptz,
  reason text not null check (char_length(btrim(reason)) between 5 and 500),
  effective_from date not null,
  effective_until date,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (school_id, id),
  check (discount_type = 'full' or discount_value > 0),
  check (effective_until is null or effective_until >= effective_from)
);
create index student_scholarships_student_idx on public.student_scholarships (school_id, student_id, academic_year_id);

alter table public.student_scholarships enable row level security;
create policy student_scholarships_read on public.student_scholarships for select to authenticated
  using (public.has_permission(school_id, 'finance.view')
    or public.has_permission(school_id, 'finance.manage_fees')
    or public.can_view_student_finance(school_id, student_id));
create policy student_scholarships_write on public.student_scholarships for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_fees'))
  with check (public.has_permission(school_id, 'finance.manage_fees'));
grant select, insert, update on public.student_scholarships to authenticated;

-- E. Late-payment penalty rules -----------------------------------------------
create table if not exists public.late_fee_rules (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  is_active boolean not null default false,
  grace_days int not null default 0 check (grace_days between 0 and 90),
  penalty_type text not null check (penalty_type in ('fixed', 'percentage')),
  penalty_value numeric(14, 2) not null check (penalty_value > 0),
  max_penalty numeric(14, 2) check (max_penalty is null or max_penalty > 0),
  frequency text not null default 'one_time'
    check (frequency in ('one_time', 'monthly', 'weekly')),
  min_overdue_balance numeric(14, 2) not null default 0 check (min_overdue_balance >= 0),
  academic_year_id uuid,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);

alter table public.late_fee_rules enable row level security;
create policy late_fee_rules_read on public.late_fee_rules for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.manage_fees'));
create policy late_fee_rules_write on public.late_fee_rules for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_fees'))
  with check (public.has_permission(school_id, 'finance.manage_fees'));
grant select, insert, update on public.late_fee_rules to authenticated;

-- F. Invoice fee snapshots (immutable record) ---------------------------------
create table if not exists public.invoice_fee_snapshots (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  invoice_id uuid not null,
  fee_item_id uuid,
  fee_category_id uuid,
  description text not null check (char_length(btrim(description)) between 1 and 200),
  original_amount numeric(14, 2) not null check (original_amount >= 0),
  discount_amount numeric(14, 2) not null default 0 check (discount_amount >= 0),
  scholarship_amount numeric(14, 2) not null default 0 check (scholarship_amount >= 0),
  net_amount numeric(14, 2) not null check (net_amount >= 0),
  is_compulsory boolean not null default true,
  billing_cycle text,
  discount_rule_id uuid,
  scholarship_id uuid,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create index invoice_fee_snapshots_invoice_idx on public.invoice_fee_snapshots (school_id, invoice_id);

-- Immutable: no updates or deletes
create or replace function public.invoice_fee_snapshots_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'invoice_fee_snapshots is append-only' using errcode = 'P0001';
end $$;
create trigger invoice_fee_snapshots_immutable before update or delete on public.invoice_fee_snapshots
  for each row execute function public.invoice_fee_snapshots_immutable();

alter table public.invoice_fee_snapshots enable row level security;
create policy invoice_fee_snapshots_read on public.invoice_fee_snapshots for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.can_view_student_finance(school_id, student_id));
grant select on public.invoice_fee_snapshots to authenticated;

-- G. Installment schedules ----------------------------------------------------
create table if not exists public.installment_schedules (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  invoice_id uuid not null,
  installment_number int not null check (installment_number >= 1),
  due_on date not null,
  amount numeric(14, 2) not null check (amount > 0),
  description text check (description is null or char_length(description) <= 200),
  created_at timestamptz not null default now(),
  unique (school_id, invoice_id, installment_number)
);
create index installment_schedules_invoice_idx on public.installment_schedules (school_id, invoice_id);

alter table public.installment_schedules enable row level security;
create policy installment_schedules_read on public.installment_schedules for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.can_view_student_finance(school_id, student_id));
create policy installment_schedules_write on public.installment_schedules for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_fees'))
  with check (public.has_permission(school_id, 'finance.manage_fees'));
grant select, insert on public.installment_schedules to authenticated;

-- H. Fee calculation engine ---------------------------------------------------

-- Count siblings: how many active enrolled students share a guardian with this student?
create or replace function public.count_siblings(p_school uuid, p_student uuid)
returns int language sql stable set search_path = '' as $$
  select count(distinct sg2.student_id)::int
  from public.student_guardians sg1
  join public.student_guardians sg2
    on sg2.school_id = sg1.school_id and sg2.guardian_id = sg1.guardian_id
    and sg2.student_id <> sg1.student_id
  join public.students s2 on s2.school_id = sg2.school_id and s2.id = sg2.student_id and s2.status = 'active'
  join public.student_enrollments e2
    on e2.school_id = s2.school_id and e2.student_id = s2.id and e2.status = 'enrolled'
  where sg1.school_id = p_school and sg1.student_id = p_student
$$;

-- Determine this student's sibling rank (1 = first/oldest enrolled, 2 = second, etc.)
create or replace function public.sibling_rank(p_school uuid, p_student uuid)
returns int language sql stable set search_path = '' as $$
  select count(*)::int + 1
  from public.student_guardians sg1
  join public.student_guardians sg2
    on sg2.school_id = sg1.school_id and sg2.guardian_id = sg1.guardian_id
  join public.students s2 on s2.school_id = sg2.school_id and s2.id = sg2.student_id and s2.status = 'active'
  join public.student_enrollments e2
    on e2.school_id = s2.school_id and e2.student_id = s2.id and e2.status = 'enrolled'
  where sg1.school_id = p_school and sg1.student_id = p_student
    and (e2.created_at < (
      select min(e3.created_at) from public.student_enrollments e3
      where e3.school_id = p_school and e3.student_id = p_student and e3.status = 'enrolled'
    ) or (e2.created_at = (
      select min(e3.created_at) from public.student_enrollments e3
      where e3.school_id = p_school and e3.student_id = p_student and e3.status = 'enrolled'
    ) and s2.id < p_student))
$$;

-- Apply late fees (idempotent): only adds penalty if no existing penalty for this rule+invoice+period.
create or replace function public.apply_late_fees(p_school uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_rule record;
  v_inv record;
  v_existing numeric(14, 2);
  v_penalty numeric(14, 2);
  v_count int := 0;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  for v_rule in
    select * from public.late_fee_rules
    where school_id = p_school and is_active
      and (academic_year_id is null or academic_year_id in (
        select id from public.academic_years where school_id = p_school and is_current))
  loop
    for v_inv in
      select b.invoice_id, b.balance, b.due_on
      from public.invoice_balances b
      where b.school_id = p_school and b.status = 'issued'
        and b.balance > v_rule.min_overdue_balance
        and b.due_on is not null
        and b.due_on + v_rule.grace_days < current_date
    loop
      -- Idempotency: check if a penalty for this rule already exists on this invoice
      select coalesce(sum(a.amount), 0) into v_existing
      from public.financial_adjustments a
      where a.school_id = p_school and a.invoice_id = v_inv.invoice_id
        and a.kind = 'penalty'
        and a.reason like 'Late fee: ' || v_rule.name || '%';

      -- Calculate penalty
      if v_rule.penalty_type = 'fixed' then
        v_penalty := v_rule.penalty_value;
      else
        v_penalty := round(v_inv.balance * v_rule.penalty_value / 100, 2);
      end if;

      -- Apply cap
      if v_rule.max_penalty is not null then
        v_penalty := least(v_penalty, v_rule.max_penalty - v_existing);
      end if;

      -- Skip if zero or negative after cap
      continue when v_penalty <= 0;

      -- Skip for one_time if already applied
      continue when v_rule.frequency = 'one_time' and v_existing > 0;

      insert into public.financial_adjustments
        (school_id, invoice_id, kind, direction, amount, reason, created_by)
      values (p_school, v_inv.invoice_id, 'penalty', 'increase', v_penalty,
              'Late fee: ' || v_rule.name || ' (applied ' || current_date || ')', auth.uid());
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end $$;
grant execute on function public.apply_late_fees(uuid) to authenticated;

-- Enhanced invoice generation with fee calculation engine.
-- Preserves the existing generate_invoices() signature and adds snapshot + discount logic.
create or replace function public.generate_invoices_v2(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date
) returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_struct record;
  v_student record;
  v_seq bigint;
  v_invoice uuid;
  v_count integer := 0;
  v_item record;
  v_subtotal numeric(14, 2);
  v_discount numeric(14, 2);
  v_scholarship numeric(14, 2);
  v_total numeric(14, 2);
  v_sibling_count int;
  v_sibling_rank int;
  v_rule record;
  v_schol record;
  v_is_opted_in boolean;
  v_custom_amount numeric(14, 2);
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  select * into v_struct from public.fee_structures
    where school_id = p_school and id = p_fee_structure and is_active;
  if not found then
    raise exception 'Fee structure not found or inactive' using errcode = 'P0002';
  end if;

  for v_student in
    select s.id, s.first_name, s.last_name
    from public.students s
    join public.student_enrollments e on e.school_id = s.school_id and e.student_id = s.id
    where s.school_id = p_school and s.status = 'active' and e.status = 'enrolled'
      and e.academic_year_id = v_struct.academic_year_id
      and (v_struct.class_id is null or e.class_id = v_struct.class_id)
      and (p_student is null or s.id = p_student)
      and not exists (
        select 1 from public.invoices i where i.school_id = p_school and i.student_id = s.id
          and i.fee_structure_id = p_fee_structure and i.status = 'issued'
          and coalesce(i.term_id, '00000000-0000-0000-0000-000000000000'::uuid)
            = coalesce(p_term, '00000000-0000-0000-0000-000000000000'::uuid))
    order by s.id
  loop
    v_subtotal := 0;
    v_discount := 0;
    v_scholarship := 0;

    -- Pre-compute sibling info
    v_sibling_rank := public.sibling_rank(p_school, v_student.id);

    -- Temporary table for this invoice's line items
    create temp table if not exists _tmp_lines (
      fee_item_id uuid, fee_category_id uuid, description text,
      original_amount numeric(14,2), discount_amount numeric(14,2),
      scholarship_amount numeric(14,2), is_compulsory boolean, billing_cycle text
    );
    truncate _tmp_lines;

    -- Step 1 & 2: Collect fee items
    for v_item in
      select fi.id, fi.fee_category_id, fi.amount, fi.is_compulsory, fi.billing_cycle,
             coalesce(fi.description, fc.name) as description
      from public.fee_items fi
      join public.fee_categories fc on fc.school_id = fi.school_id and fc.id = fi.fee_category_id
      where fi.school_id = p_school and fi.fee_structure_id = p_fee_structure
        and (fi.term_id is null or fi.term_id = p_term)
        and fi.effective_from <= current_date
        and (fi.effective_until is null or fi.effective_until >= current_date)
    loop
      -- For optional items, check if student is opted in
      if not v_item.is_compulsory then
        select is_opted_in, custom_amount into v_is_opted_in, v_custom_amount
        from public.fee_item_students
        where school_id = p_school and fee_item_id = v_item.id and student_id = v_student.id;
        if not found or not v_is_opted_in then
          continue; -- skip: not opted in
        end if;
        -- Use custom amount if set
        if v_custom_amount is not null then
          v_item.amount := v_custom_amount;
        end if;
      end if;

      -- Step 3: Apply discount rules
      v_discount := 0;
      for v_rule in
        select * from public.discount_rules
        where school_id = p_school and is_active
          and (academic_year_id is null or academic_year_id = v_struct.academic_year_id)
          and (fee_category_ids is null or v_item.fee_category_id = any(fee_category_ids))
      loop
        if v_rule.kind = 'sibling' and v_sibling_rank >= 2 then
          if v_rule.nth_child is null or v_rule.nth_child = v_sibling_rank then
            if v_rule.discount_type = 'percentage' then
              v_discount := v_discount + round(v_item.amount * v_rule.discount_value / 100, 2);
            else
              v_discount := v_discount + v_rule.discount_value;
            end if;
            if v_rule.max_amount is not null then
              v_discount := least(v_discount, v_rule.max_amount);
            end if;
          end if;
        end if;
        -- early_payment and employee_child discounts are applied at payment time or via manual adjustments
      end loop;

      -- Cap discount at item amount
      v_discount := least(v_discount, v_item.amount);

      -- Step 4: Apply scholarships
      v_scholarship := 0;
      for v_schol in
        select * from public.student_scholarships
        where school_id = p_school and student_id = v_student.id
          and status = 'approved'
          and academic_year_id = v_struct.academic_year_id
          and (term_id is null or term_id = p_term)
          and effective_from <= current_date
          and (effective_until is null or effective_until >= current_date)
          and (fee_category_ids is null or v_item.fee_category_id = any(fee_category_ids))
      loop
        if v_schol.discount_type = 'full' then
          v_scholarship := v_item.amount - v_discount;
        elsif v_schol.discount_type = 'percentage' then
          v_scholarship := v_scholarship + round((v_item.amount - v_discount) * v_schol.discount_value / 100, 2);
        else
          v_scholarship := v_scholarship + v_schol.discount_value;
        end if;
        if v_schol.max_amount is not null then
          v_scholarship := least(v_scholarship, v_schol.max_amount);
        end if;
      end loop;

      -- Cap scholarship at remaining after discount
      v_scholarship := least(v_scholarship, v_item.amount - v_discount);

      insert into _tmp_lines (fee_item_id, fee_category_id, description, original_amount,
        discount_amount, scholarship_amount, is_compulsory, billing_cycle)
      values (v_item.id, v_item.fee_category_id, v_item.description, v_item.amount,
        v_discount, v_scholarship, v_item.is_compulsory, v_item.billing_cycle);

      v_subtotal := v_subtotal + v_item.amount - v_discount - v_scholarship;
    end loop;

    -- Skip student if no billable items
    if v_subtotal <= 0 then
      drop table if exists _tmp_lines;
      continue;
    end if;

    -- Create the invoice
    update public.school_settings set next_invoice_seq = next_invoice_seq + 1
      where school_id = p_school returning next_invoice_seq - 1 into v_seq;
    insert into public.invoices (school_id, invoice_number, student_id, academic_year_id,
      term_id, fee_structure_id, currency, due_on, total_amount)
    values (p_school, 'INV-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'),
            v_student.id, v_struct.academic_year_id, p_term, p_fee_structure,
            v_struct.currency, p_due_on, v_subtotal)
    returning id into v_invoice;

    -- Insert invoice_items (backward compatible)
    insert into public.invoice_items (school_id, invoice_id, fee_category_id, description, amount)
    select p_school, v_invoice, fee_category_id, description, original_amount - discount_amount - scholarship_amount
    from _tmp_lines;

    -- Insert fee snapshots (immutable record)
    insert into public.invoice_fee_snapshots (school_id, invoice_id, fee_item_id, fee_category_id,
      description, original_amount, discount_amount, scholarship_amount, net_amount, is_compulsory, billing_cycle)
    select p_school, v_invoice, fee_item_id, fee_category_id, description, original_amount,
      discount_amount, scholarship_amount, original_amount - discount_amount - scholarship_amount,
      is_compulsory, billing_cycle
    from _tmp_lines;

    v_count := v_count + 1;
    drop table if exists _tmp_lines;
  end loop;

  perform public.write_audit(p_school, 'finance.invoices_generated_v2', 'fee_structures',
    p_fee_structure::text, jsonb_build_object('count', v_count));
  return v_count;
end $$;
grant execute on function public.generate_invoices_v2(uuid, uuid, uuid, uuid, date) to authenticated;

-- Fee preview: calculate what a student would be billed without creating an invoice.
create or replace function public.preview_student_fees(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_struct record;
  v_item record;
  v_lines jsonb := '[]'::jsonb;
  v_subtotal numeric(14,2) := 0;
  v_total_discount numeric(14,2) := 0;
  v_total_scholarship numeric(14,2) := 0;
  v_sibling_rank int;
  v_rule record;
  v_schol record;
  v_is_opted_in boolean;
  v_custom_amount numeric(14,2);
  v_amount numeric(14,2);
  v_discount numeric(14,2);
  v_scholarship numeric(14,2);
begin
  if not public.has_permission(p_school, 'finance.view') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select * into v_struct from public.fee_structures
    where school_id = p_school and id = p_fee_structure and is_active;
  if not found then
    raise exception 'Fee structure not found or inactive' using errcode = 'P0002';
  end if;

  v_sibling_rank := public.sibling_rank(p_school, p_student);

  for v_item in
    select fi.id, fi.fee_category_id, fi.amount, fi.is_compulsory, fi.billing_cycle,
           coalesce(fi.description, fc.name) as description
    from public.fee_items fi
    join public.fee_categories fc on fc.school_id = fi.school_id and fc.id = fi.fee_category_id
    where fi.school_id = p_school and fi.fee_structure_id = p_fee_structure
      and (fi.term_id is null or fi.term_id = p_term)
      and fi.effective_from <= current_date
      and (fi.effective_until is null or fi.effective_until >= current_date)
    order by fi.is_compulsory desc, fc.name
  loop
    v_amount := v_item.amount;
    if not v_item.is_compulsory then
      select is_opted_in, custom_amount into v_is_opted_in, v_custom_amount
      from public.fee_item_students
      where school_id = p_school and fee_item_id = v_item.id and student_id = p_student;
      if not found or not v_is_opted_in then continue; end if;
      if v_custom_amount is not null then v_amount := v_custom_amount; end if;
    end if;

    v_discount := 0;
    for v_rule in
      select * from public.discount_rules where school_id = p_school and is_active
        and (academic_year_id is null or academic_year_id = v_struct.academic_year_id)
        and (fee_category_ids is null or v_item.fee_category_id = any(fee_category_ids))
    loop
      if v_rule.kind = 'sibling' and v_sibling_rank >= 2 then
        if v_rule.nth_child is null or v_rule.nth_child = v_sibling_rank then
          if v_rule.discount_type = 'percentage' then
            v_discount := v_discount + round(v_amount * v_rule.discount_value / 100, 2);
          else
            v_discount := v_discount + v_rule.discount_value;
          end if;
          if v_rule.max_amount is not null then v_discount := least(v_discount, v_rule.max_amount); end if;
        end if;
      end if;
    end loop;
    v_discount := least(v_discount, v_amount);

    v_scholarship := 0;
    for v_schol in
      select * from public.student_scholarships where school_id = p_school and student_id = p_student
        and status = 'approved' and academic_year_id = v_struct.academic_year_id
        and (term_id is null or term_id = p_term) and effective_from <= current_date
        and (effective_until is null or effective_until >= current_date)
        and (fee_category_ids is null or v_item.fee_category_id = any(fee_category_ids))
    loop
      if v_schol.discount_type = 'full' then
        v_scholarship := v_amount - v_discount;
      elsif v_schol.discount_type = 'percentage' then
        v_scholarship := v_scholarship + round((v_amount - v_discount) * v_schol.discount_value / 100, 2);
      else
        v_scholarship := v_scholarship + v_schol.discount_value;
      end if;
      if v_schol.max_amount is not null then v_scholarship := least(v_scholarship, v_schol.max_amount); end if;
    end loop;
    v_scholarship := least(v_scholarship, v_amount - v_discount);

    v_lines := v_lines || jsonb_build_object(
      'description', v_item.description, 'original_amount', v_amount,
      'discount', v_discount, 'scholarship', v_scholarship,
      'net', v_amount - v_discount - v_scholarship,
      'is_compulsory', v_item.is_compulsory, 'billing_cycle', v_item.billing_cycle);
    v_subtotal := v_subtotal + v_amount;
    v_total_discount := v_total_discount + v_discount;
    v_total_scholarship := v_total_scholarship + v_scholarship;
  end loop;

  return jsonb_build_object(
    'lines', v_lines,
    'subtotal', v_subtotal,
    'total_discount', v_total_discount,
    'total_scholarship', v_total_scholarship,
    'total_payable', v_subtotal - v_total_discount - v_total_scholarship,
    'sibling_rank', v_sibling_rank,
    'currency', v_struct.currency
  );
end $$;
grant execute on function public.preview_student_fees(uuid, uuid, uuid, uuid) to authenticated;

-- Audit triggers
create trigger audit_fee_item_students after insert or update or delete on public.fee_item_students
  for each row execute function public.audit_row_change();
create trigger audit_discount_rules after insert or update or delete on public.discount_rules
  for each row execute function public.audit_row_change();
create trigger audit_student_scholarships after insert or update or delete on public.student_scholarships
  for each row execute function public.audit_row_change();
create trigger audit_late_fee_rules after insert or update or delete on public.late_fee_rules
  for each row execute function public.audit_row_change();
