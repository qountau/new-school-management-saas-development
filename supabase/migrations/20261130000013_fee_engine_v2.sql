-- ============================================================================
-- 000013  Fee engine v2 (forward migration over 000002)
--
-- AUTHORITATIVE CALCULATION SPECIFICATION  (mirrored 1:1 by src/lib/fees/*,
-- see docs/finance/FEE_CALCULATION_SPEC.md; parity enforced by tests):
--
--  Items       compulsory items always; optional items only when the student is
--              opted in (custom_amount overrides the item amount).
--              Order: is_compulsory desc, category name, item id.
--  Discounts   per item, rules ordered by (created_at, id); each ELIGIBLE rule
--              yields  pct: round_half_up(amount*value/100, 2)  |  fixed: value,
--              capped by ITS OWN max_amount; the sum is capped at the item amount.
--      sibling         rank >= 2 and (nth_child is null or nth_child = rank)
--      employee_child  approved student_discount_eligibility row of that kind
--      staff           approved student_discount_eligibility row of that kind
--      custom          approved eligibility row bound to THIS rule id
--      early_payment   NOT an invoice-time discount: applied as a financial
--                      adjustment when payments cover (amount due - discount)
--                      on or before (due_on - early_payment_days).
--  Scholarships per item on (amount - discount), ordered (created_at, id):
--              full | pct | fixed; max_amount is a CUMULATIVE cap per scholarship
--              across all items of the invoice; never exceeds what is left of the
--              item.
--  Billing     period_key per cycle; a (fee item, student, period_key) is billed at
--  cycles      most once, enforced by the fee_item_charges unique key.
--              one_time 'once' | annual 'Y:<year>' | term 'T:<term|none>' |
--              monthly 'M:YYYY-MM' | custom 'C:<n-month block>'.
-- ============================================================================

-- A. Schema -------------------------------------------------------------------
alter table public.fee_items
  add column if not exists custom_interval_months int;
update public.fee_items set custom_interval_months = 12
  where billing_cycle = 'custom' and custom_interval_months is null;
alter table public.fee_items drop constraint if exists fee_items_custom_interval_chk;
alter table public.fee_items add constraint fee_items_custom_interval_chk check (
  (billing_cycle = 'custom' and custom_interval_months between 1 and 120)
  or (billing_cycle <> 'custom' and custom_interval_months is null));

alter table public.discount_rules
  add column if not exists early_payment_days int
    check (early_payment_days is null or early_payment_days between 1 and 365);
-- Rules that cannot work as configured must not look active.
update public.discount_rules set is_active = false, early_payment_days = coalesce(early_payment_days, 7)
  where kind = 'early_payment' and early_payment_days is null;
update public.discount_rules set nth_child = null where kind <> 'sibling' and nth_child is not null;
alter table public.discount_rules drop constraint if exists discount_rules_kind_params_chk;
alter table public.discount_rules add constraint discount_rules_kind_params_chk check (
  (kind = 'early_payment') = (early_payment_days is not null)) ;
alter table public.discount_rules drop constraint if exists discount_rules_nth_child_chk;
alter table public.discount_rules add constraint discount_rules_nth_child_chk
  check (kind = 'sibling' or nth_child is null);
alter table public.discount_rules drop constraint if exists discount_rules_pct_chk;
alter table public.discount_rules add constraint discount_rules_pct_chk
  check (discount_type <> 'percentage' or discount_value <= 100) not valid;

-- Eligibility register for employee_child / staff / custom discounts.
create table if not exists public.student_discount_eligibility (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  student_id uuid not null,
  kind text not null check (kind in ('employee_child', 'staff', 'custom')),
  discount_rule_id uuid references public.discount_rules (id) on delete cascade,
  staff_user_id uuid references auth.users (id) on delete set null,
  reason text not null check (char_length(btrim(reason)) between 5 and 300),
  status text not null default 'approved' check (status in ('pending', 'approved', 'revoked')),
  effective_from date not null default current_date,
  effective_until date,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  check ((kind = 'custom') = (discount_rule_id is not null)),
  check (effective_until is null or effective_until >= effective_from)
);
create index if not exists student_discount_elig_idx
  on public.student_discount_eligibility (school_id, student_id, status);
alter table public.student_discount_eligibility enable row level security;
create policy student_discount_elig_read on public.student_discount_eligibility for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.manage_fees'));
create policy student_discount_elig_write on public.student_discount_eligibility for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_fees'))
  with check (public.has_permission(school_id, 'finance.manage_fees'));
grant select, insert, update on public.student_discount_eligibility to authenticated;
create trigger audit_student_discount_eligibility
  after insert or update or delete on public.student_discount_eligibility
  for each row execute function public.audit_row_change();

-- Recurring cycles (monthly / custom) legitimately create several invoices for the same
-- structure+term, so the legacy one-invoice-per-term index becomes one-invoice-per-BILLING-RUN
-- (billing_period = the run's billing date).  Duplicate charging is prevented by the ledger below.
alter table public.invoices add column if not exists billing_period date;
drop index if exists public.invoices_one_per_structure_term;
create unique index invoices_one_per_structure_term on public.invoices (
  school_id, student_id, fee_structure_id,
  coalesce(term_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(billing_period, '0001-01-01'::date))
  where status = 'issued' and fee_structure_id is not null;

-- Billing ledger: duplicate-charge protection across runs.
create table if not exists public.fee_item_charges (
  school_id uuid not null,
  fee_item_id uuid not null,
  student_id uuid not null,
  period_key text not null check (char_length(period_key) between 3 and 80),
  invoice_id uuid not null,
  amount numeric(14, 2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  primary key (school_id, fee_item_id, student_id, period_key),
  foreign key (school_id, invoice_id) references public.invoices (school_id, id) on delete restrict
);
create index if not exists fee_item_charges_invoice_idx on public.fee_item_charges (school_id, invoice_id);
alter table public.fee_item_charges enable row level security;
create policy fee_item_charges_read on public.fee_item_charges for select to authenticated
  using (public.has_permission(school_id, 'finance.view'));
grant select on public.fee_item_charges to authenticated;

-- Voiding an invoice releases its billing periods so they can be billed again.
create or replace function public.release_fee_charges_on_void()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'void' and old.status is distinct from 'void' then
    delete from public.fee_item_charges where school_id = new.school_id and invoice_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists release_fee_charges_on_void on public.invoices;
create trigger release_fee_charges_on_void after update of status on public.invoices
  for each row execute function public.release_fee_charges_on_void();

-- Backfill the ledger from invoices that already exist (no double billing after upgrade).
insert into public.fee_item_charges (school_id, fee_item_id, student_id, period_key, invoice_id, amount)
select distinct on (i.school_id, fi.id, i.student_id, k.key)
       i.school_id, fi.id, i.student_id, k.key, i.id, fi.amount
from public.invoices i
join public.fee_items fi on fi.school_id = i.school_id and fi.fee_structure_id = i.fee_structure_id
  and (fi.term_id is null or fi.term_id = i.term_id)
cross join lateral (select case fi.billing_cycle
    when 'one_time' then 'once'
    when 'annual' then 'Y:' || i.academic_year_id::text
    when 'term' then 'T:' || coalesce(i.term_id::text, 'none')
    when 'monthly' then 'M:' || to_char(i.issued_on, 'YYYY-MM')
    else 'C:' || (((extract(year from i.issued_on)::int * 12 + extract(month from i.issued_on)::int - 1)
                   / fi.custom_interval_months))::text end as key) k
where i.status <> 'void' and i.fee_structure_id is not null
  and (fi.is_compulsory or exists (
        select 1 from public.fee_item_students s
        where s.school_id = i.school_id and s.fee_item_id = fi.id and s.student_id = i.student_id and s.is_opted_in))
order by i.school_id, fi.id, i.student_id, k.key, i.issued_on
on conflict do nothing;

-- B. Sibling rank: DISTINCT siblings only (P1-11) -----------------------------
create or replace function public.sibling_rank(p_school uuid, p_student uuid)
returns int language sql stable set search_path = '' as $$
  with mine as (
    select min(e.created_at) as first_enrolled
    from public.student_enrollments e
    where e.school_id = p_school and e.student_id = p_student and e.status = 'enrolled'
  ),
  sibs as (
    select distinct sg2.student_id as sid
    from public.student_guardians sg1
    join public.student_guardians sg2
      on sg2.school_id = sg1.school_id and sg2.guardian_id = sg1.guardian_id
     and sg2.student_id <> sg1.student_id
    where sg1.school_id = p_school and sg1.student_id = p_student
  ),
  sib_first as (
    select s.sid, min(e2.created_at) as first_enrolled
    from sibs s
    join public.students st on st.school_id = p_school and st.id = s.sid and st.status = 'active'
    join public.student_enrollments e2
      on e2.school_id = p_school and e2.student_id = s.sid and e2.status = 'enrolled'
    group by s.sid
  )
  select count(*)::int + 1
  from sib_first f, mine m
  where m.first_enrolled is not null
    and (f.first_enrolled < m.first_enrolled
         or (f.first_enrolled = m.first_enrolled and f.sid < p_student))
$$;

-- C. THE calculation function: used by preview AND invoice generation (P1-13) --
create or replace function public.compute_fee_lines(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_on date default current_date
) returns table (
  fee_item_id uuid, fee_category_id uuid, description text,
  original_amount numeric, discount_amount numeric, scholarship_amount numeric, net_amount numeric,
  is_compulsory boolean, billing_cycle text, period_key text)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_struct record; v_rank int; v_item record; v_rule record; v_schol record;
  v_key text; v_opted boolean; v_custom numeric; v_amount numeric; v_ok boolean;
  v_disc numeric; v_d numeric; v_sch numeric; v_s numeric; v_base numeric;
  v_used jsonb := '{}'::jsonb; v_prev numeric;
begin
  select * into v_struct from public.fee_structures where school_id = p_school and id = p_fee_structure;
  if not found then raise exception 'Fee structure not found' using errcode = 'P0002'; end if;
  v_rank := public.sibling_rank(p_school, p_student);

  for v_item in
    select fi.id, fi.fee_category_id, fi.amount, fi.is_compulsory, fi.billing_cycle,
           fi.custom_interval_months, coalesce(fi.description, fc.name) as description
    from public.fee_items fi
    join public.fee_categories fc on fc.school_id = fi.school_id and fc.id = fi.fee_category_id
    where fi.school_id = p_school and fi.fee_structure_id = p_fee_structure
      and (fi.term_id is null or fi.term_id = p_term)
      and fi.effective_from <= p_on
      and (fi.effective_until is null or fi.effective_until >= p_on)
    order by fi.is_compulsory desc, fc.name, fi.id
  loop
    -- billing-period eligibility ------------------------------------------------
    v_key := case v_item.billing_cycle
      when 'one_time' then 'once'
      when 'annual'   then 'Y:' || v_struct.academic_year_id::text
      when 'term'     then 'T:' || coalesce(p_term::text, 'none')
      when 'monthly'  then 'M:' || to_char(p_on, 'YYYY-MM')
      else 'C:' || ((extract(year from p_on)::int * 12 + extract(month from p_on)::int - 1)
                    / v_item.custom_interval_months)::text end;
    continue when exists (
      select 1 from public.fee_item_charges c
      where c.school_id = p_school and c.fee_item_id = v_item.id
        and c.student_id = p_student and c.period_key = v_key);

    v_amount := v_item.amount;
    if not v_item.is_compulsory then
      select s.is_opted_in, s.custom_amount into v_opted, v_custom
        from public.fee_item_students s
        where s.school_id = p_school and s.fee_item_id = v_item.id and s.student_id = p_student;
      if not found or not v_opted then continue; end if;
      v_amount := coalesce(v_custom, v_amount);
    end if;

    -- discounts -------------------------------------------------------------------
    v_disc := 0;
    for v_rule in
      select * from public.discount_rules r
      where r.school_id = p_school and r.is_active and r.kind <> 'early_payment'
        and (r.academic_year_id is null or r.academic_year_id = v_struct.academic_year_id)
        and (r.fee_category_ids is null or v_item.fee_category_id = any (r.fee_category_ids))
      order by r.created_at, r.id
    loop
      if v_rule.kind = 'sibling' then
        v_ok := v_rank >= 2 and (v_rule.nth_child is null or v_rule.nth_child = v_rank);
      else
        v_ok := exists (
          select 1 from public.student_discount_eligibility e
          where e.school_id = p_school and e.student_id = p_student and e.status = 'approved'
            and e.effective_from <= p_on and (e.effective_until is null or e.effective_until >= p_on)
            and ((v_rule.kind = 'custom' and e.discount_rule_id = v_rule.id)
              or (v_rule.kind in ('employee_child', 'staff') and e.kind = v_rule.kind
                  and (e.discount_rule_id is null or e.discount_rule_id = v_rule.id))));
      end if;
      continue when not v_ok;
      v_d := case when v_rule.discount_type = 'percentage'
                  then round(v_amount * v_rule.discount_value / 100, 2) else v_rule.discount_value end;
      if v_rule.max_amount is not null then v_d := least(v_d, v_rule.max_amount); end if;
      v_disc := v_disc + v_d;
    end loop;
    v_disc := least(v_disc, v_amount);

    -- scholarships (cumulative max_amount cap per scholarship) -------------------
    v_base := v_amount - v_disc;
    v_sch := 0;
    for v_schol in
      select * from public.student_scholarships sc
      where sc.school_id = p_school and sc.student_id = p_student and sc.status = 'approved'
        and sc.academic_year_id = v_struct.academic_year_id
        and (sc.term_id is null or sc.term_id = p_term)
        and sc.effective_from <= p_on and (sc.effective_until is null or sc.effective_until >= p_on)
        and (sc.fee_category_ids is null or v_item.fee_category_id = any (sc.fee_category_ids))
      order by sc.created_at, sc.id
    loop
      v_s := case v_schol.discount_type
               when 'full' then v_base
               when 'percentage' then round(v_base * v_schol.discount_value / 100, 2)
               else v_schol.discount_value end;
      if v_schol.max_amount is not null then
        v_prev := coalesce((v_used ->> v_schol.id::text)::numeric, 0);
        v_s := least(v_s, greatest(v_schol.max_amount - v_prev, 0));
      end if;
      v_s := least(v_s, v_base - v_sch);
      if v_schol.max_amount is not null then
        v_used := jsonb_set(v_used, array[v_schol.id::text],
                            to_jsonb(coalesce((v_used ->> v_schol.id::text)::numeric, 0) + v_s));
      end if;
      v_sch := v_sch + v_s;
    end loop;

    fee_item_id := v_item.id; fee_category_id := v_item.fee_category_id; description := v_item.description;
    original_amount := v_amount; discount_amount := v_disc; scholarship_amount := v_sch;
    net_amount := v_amount - v_disc - v_sch; is_compulsory := v_item.is_compulsory;
    billing_cycle := v_item.billing_cycle; period_key := v_key;
    return next;
  end loop;
end $$;
revoke all on function public.compute_fee_lines(uuid, uuid, uuid, uuid, date) from public, anon, authenticated;

-- D. Installments --------------------------------------------------------------
create or replace function public._installment_rows(p_total numeric, p_count int, p_first_due date, p_interval int)
returns table (installment_number int, due_on date, amount numeric)
language sql immutable set search_path = '' as $$
  with t as (select round(p_total * 100)::bigint as cents)
  select g, p_first_due + (g - 1) * p_interval,
         (((t.cents / p_count) + case when g > p_count - (t.cents % p_count) then 1 else 0 end)::numeric / 100)
  from t, generate_series(1, p_count) g
$$;

alter table public.installment_schedules
  drop constraint if exists installment_schedules_invoice_fk;
alter table public.installment_schedules
  add constraint installment_schedules_invoice_fk foreign key (school_id, invoice_id)
  references public.invoices (school_id, id) on delete cascade;

create or replace function public.installments_sum_check()
returns trigger language plpgsql set search_path = '' as $$
declare v_inv uuid; v_school uuid; v_n int; v_sum numeric; v_total numeric;
begin
  v_inv := coalesce(new.invoice_id, old.invoice_id);
  v_school := coalesce(new.school_id, old.school_id);
  select count(*), coalesce(sum(amount), 0) into v_n, v_sum
    from public.installment_schedules where school_id = v_school and invoice_id = v_inv;
  if v_n = 0 then return null; end if;
  select total_amount into v_total from public.invoices where school_id = v_school and id = v_inv;
  if v_total is null then return null; end if;
  if v_sum <> v_total then
    raise exception 'Installments (%) must add up exactly to the invoice total (%)', v_sum, v_total
      using errcode = '23514';
  end if;
  return null;
end $$;
drop trigger if exists installments_sum_check on public.installment_schedules;
create constraint trigger installments_sum_check
  after insert or update or delete on public.installment_schedules
  deferrable initially deferred for each row execute function public.installments_sum_check();

-- Installment state is DERIVED from the parent invoice's confirmed payments,
-- allocated oldest installment first (waterfall).  Adjustments (penalties,
-- waivers) beyond the scheduled total are shown as 'unscheduled_adjustment'.
create or replace view public.installment_status with (security_invoker = true) as
select x.*,
       x.amount - x.paid_towards as outstanding,
       case when x.amount - x.paid_towards <= 0 then 'paid'
            when x.due_on < (now() at time zone 'Africa/Dar_es_Salaam')::date then 'overdue'
            when x.paid_towards > 0 then 'partially_paid'
            else 'upcoming' end as state
from (
  select s.id, s.school_id, s.invoice_id, s.installment_number, s.due_on, s.amount,
         b.invoice_number, b.student_id, b.currency, b.total_amount as invoice_total,
         b.paid_amount as invoice_paid, b.balance as invoice_balance, b.amount_due,
         b.amount_due - b.total_amount as unscheduled_adjustment,
         greatest(least(s.amount,
           b.paid_amount - coalesce(sum(s.amount) over (
             partition by s.school_id, s.invoice_id order by s.installment_number
             rows between unbounded preceding and 1 preceding), 0)), 0)::numeric(14, 2) as paid_towards
  from public.installment_schedules s
  join public.invoice_balances b on b.school_id = s.school_id and b.invoice_id = s.invoice_id
) x;
grant select on public.installment_status to authenticated;

create or replace function public.create_installment_plan(
  p_school uuid, p_invoice uuid, p_count int, p_first_due date, p_interval_days int default 30
) returns int language plpgsql security definer set search_path = '' as $$
declare v_inv public.invoices%rowtype;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_count is null or p_count not between 2 and 24 then
    raise exception 'Installment count must be between 2 and 24' using errcode = '22023';
  end if;
  if p_interval_days is null or p_interval_days not between 1 and 366 or p_first_due is null then
    raise exception 'A first due date and an interval of 1-366 days are required' using errcode = '22023';
  end if;
  select * into v_inv from public.invoices where school_id = p_school and id = p_invoice for update;
  if not found or v_inv.status <> 'issued' then
    raise exception 'Invoice not found or not open' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.installment_schedules where school_id = p_school and invoice_id = p_invoice) then
    raise exception 'This invoice already has an installment plan; cancel it first' using errcode = '23505';
  end if;
  if v_inv.total_amount * 100 < p_count then
    raise exception 'Invoice total is too small for % installments', p_count using errcode = '22023';
  end if;
  insert into public.installment_schedules (school_id, invoice_id, installment_number, due_on, amount, description)
  select p_school, p_invoice, r.installment_number, r.due_on, r.amount,
         'Installment ' || r.installment_number || ' of ' || p_count
  from public._installment_rows(v_inv.total_amount, p_count, p_first_due, p_interval_days) r;
  perform public.write_audit(p_school, 'finance.installment_plan_created', 'invoices', p_invoice::text,
    jsonb_build_object('count', p_count, 'first_due', p_first_due, 'interval_days', p_interval_days));
  return p_count;
end $$;
revoke all on function public.create_installment_plan(uuid, uuid, int, date, int) from public, anon;
grant execute on function public.create_installment_plan(uuid, uuid, int, date, int) to authenticated;

create or replace function public.cancel_installment_plan(p_school uuid, p_invoice uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  with d as (delete from public.installment_schedules
             where school_id = p_school and invoice_id = p_invoice returning 1)
  select count(*) into v_n from d;
  if v_n > 0 then
    perform public.write_audit(p_school, 'finance.installment_plan_cancelled', 'invoices', p_invoice::text,
      jsonb_build_object('installments', v_n));
  end if;
  return v_n;
end $$;
revoke all on function public.cancel_installment_plan(uuid, uuid) from public, anon;
grant execute on function public.cancel_installment_plan(uuid, uuid) to authenticated;

-- E. Invoice engine: ONE implementation behind every generation path ------------
drop function if exists public.generate_invoices_v2(uuid, uuid, uuid, uuid, date);

create or replace function public._invoice_engine(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date,
  p_installments int, p_interval_days int, p_billing_on date
) returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_struct record; v_student record; v_seq bigint; v_invoice uuid; v_count integer := 0;
  v_lines jsonb; v_total numeric(14, 2); v_scope numeric;
begin
  select * into v_struct from public.fee_structures
    where school_id = p_school and id = p_fee_structure and is_active;
  if not found then raise exception 'Fee structure not found or inactive' using errcode = 'P0002'; end if;
  if p_term is not null and not exists (
    select 1 from public.terms where school_id = p_school and id = p_term
      and academic_year_id = v_struct.academic_year_id) then
    raise exception 'The term does not belong to the fee structure academic year' using errcode = '22023';
  end if;
  if p_installments is null or p_installments not between 1 and 24
     or p_interval_days is null or p_interval_days not between 1 and 366 then
    raise exception 'Invalid installment settings' using errcode = '22023';
  end if;
  if p_installments > 1 and p_due_on is null then
    raise exception 'A due date is required for installment plans' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_scope from public.fee_items
    where school_id = p_school and fee_structure_id = p_fee_structure and (term_id is null or term_id = p_term);
  if v_scope <= 0 then
    raise exception 'The fee structure has no billable items for this term' using errcode = '22023';
  end if;

  -- serialise concurrent runs for the same structure (ledger key is the backstop)
  perform pg_advisory_xact_lock(hashtextextended('invoice-run:' || p_school::text || ':' || p_fee_structure::text, 0));

  for v_student in
    select s.id from public.students s
    join public.student_enrollments e on e.school_id = s.school_id and e.student_id = s.id
    where s.school_id = p_school and s.status = 'active' and e.status = 'enrolled'
      and e.academic_year_id = v_struct.academic_year_id
      and (v_struct.class_id is null or e.class_id = v_struct.class_id)
      and (p_student is null or s.id = p_student)
    group by s.id order by s.id
  loop
    select coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) into v_lines
      from public.compute_fee_lines(p_school, p_fee_structure, p_term, v_student.id, p_billing_on) l;
    select coalesce(sum(x.net_amount), 0) into v_total
      from jsonb_to_recordset(v_lines) as x(net_amount numeric);
    continue when v_total <= 0;

    update public.school_settings set next_invoice_seq = next_invoice_seq + 1
      where school_id = p_school returning next_invoice_seq - 1 into v_seq;
    insert into public.invoices (school_id, invoice_number, student_id, academic_year_id,
      term_id, fee_structure_id, currency, due_on, total_amount, billing_period)
    values (p_school, 'INV-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'),
            v_student.id, v_struct.academic_year_id, p_term, p_fee_structure,
            v_struct.currency, p_due_on, v_total, p_billing_on)
    returning id into v_invoice;

    insert into public.invoice_items (school_id, invoice_id, fee_category_id, description, amount)
    select p_school, v_invoice, x.fee_category_id, x.description, x.net_amount
    from jsonb_to_recordset(v_lines) as x(fee_category_id uuid, description text, net_amount numeric)
    where x.net_amount > 0;

    insert into public.invoice_fee_snapshots (school_id, invoice_id, fee_item_id, fee_category_id,
      description, original_amount, discount_amount, scholarship_amount, net_amount, is_compulsory, billing_cycle)
    select p_school, v_invoice, x.fee_item_id, x.fee_category_id, x.description, x.original_amount,
           x.discount_amount, x.scholarship_amount, x.net_amount, x.is_compulsory, x.billing_cycle
    from jsonb_to_recordset(v_lines) as x(fee_item_id uuid, fee_category_id uuid, description text,
      original_amount numeric, discount_amount numeric, scholarship_amount numeric, net_amount numeric,
      is_compulsory boolean, billing_cycle text);

    insert into public.fee_item_charges (school_id, fee_item_id, student_id, period_key, invoice_id, amount)
    select p_school, x.fee_item_id, v_student.id, x.period_key, v_invoice, x.net_amount
    from jsonb_to_recordset(v_lines) as x(fee_item_id uuid, period_key text, net_amount numeric);

    if p_installments > 1 then
      insert into public.installment_schedules (school_id, invoice_id, installment_number, due_on, amount, description)
      select p_school, v_invoice, r.installment_number, r.due_on, r.amount,
             'Installment ' || r.installment_number || ' of ' || p_installments
      from public._installment_rows(v_total, p_installments, p_due_on, p_interval_days) r;
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;
revoke all on function public._invoice_engine(uuid, uuid, uuid, uuid, date, int, int, date) from public, anon, authenticated;

-- v1 core (used by manual, term, daily-cron and enrolment paths) now runs the engine.
create or replace function public.generate_invoices_core(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date
) returns integer language sql security definer set search_path = '' as $$
  select public._invoice_engine(p_school, p_fee_structure, p_term, p_student, p_due_on, 1, 30, current_date)
$$;

create or replace function public.generate_invoices_v2(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date,
  p_installments int default 1, p_interval_days int default 30, p_billing_on date default current_date
) returns integer language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  v_count := public._invoice_engine(p_school, p_fee_structure, p_term, p_student, p_due_on,
                                    p_installments, p_interval_days, p_billing_on);
  perform public.write_audit(p_school, 'finance.invoices_generated_v2', 'fee_structures',
    p_fee_structure::text, jsonb_build_object('count', v_count, 'installments', p_installments));
  return v_count;
end $$;
revoke all on function public.generate_invoices_v2(uuid, uuid, uuid, uuid, date, int, int, date) from public, anon;
grant execute on function public.generate_invoices_v2(uuid, uuid, uuid, uuid, date, int, int, date) to authenticated;

-- F. Preview = the same function the generator uses ------------------------------
drop function if exists public.preview_student_fees(uuid, uuid, uuid, uuid);
create or replace function public.preview_student_fees(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_billing_on date default current_date
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_struct record; v_lines jsonb; v_offers jsonb;
begin
  if not public.has_permission(p_school, 'finance.view') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select * into v_struct from public.fee_structures where school_id = p_school and id = p_fee_structure and is_active;
  if not found then raise exception 'Fee structure not found or inactive' using errcode = 'P0002'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'fee_item_id', l.fee_item_id, 'description', l.description,
      'original_amount', l.original_amount, 'discount', l.discount_amount,
      'scholarship', l.scholarship_amount, 'net', l.net_amount,
      'is_compulsory', l.is_compulsory, 'billing_cycle', l.billing_cycle,
      'period_key', l.period_key)), '[]'::jsonb)
    into v_lines
    from public.compute_fee_lines(p_school, p_fee_structure, p_term, p_student, p_billing_on) l;

  select coalesce(jsonb_agg(jsonb_build_object('rule_id', r.id, 'name', r.name,
      'discount_type', r.discount_type, 'discount_value', r.discount_value,
      'pay_at_least_days_before_due', r.early_payment_days)), '[]'::jsonb)
    into v_offers
    from public.discount_rules r
    where r.school_id = p_school and r.is_active and r.kind = 'early_payment'
      and (r.academic_year_id is null or r.academic_year_id = v_struct.academic_year_id);

  return jsonb_build_object(
    'lines', v_lines,
    'subtotal', (select coalesce(sum((x ->> 'original_amount')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'total_discount', (select coalesce(sum((x ->> 'discount')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'total_scholarship', (select coalesce(sum((x ->> 'scholarship')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'total_payable', (select coalesce(sum((x ->> 'net')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'sibling_rank', public.sibling_rank(p_school, p_student),
    'early_payment_offers', v_offers,
    'currency', v_struct.currency);
end $$;
revoke all on function public.preview_student_fees(uuid, uuid, uuid, uuid, date) from public, anon;
grant execute on function public.preview_student_fees(uuid, uuid, uuid, uuid, date) to authenticated;

-- G. Early-payment discount (applied when the payment covers the discounted due) --
create table if not exists public.early_payment_applications (
  invoice_id uuid not null,
  discount_rule_id uuid not null references public.discount_rules (id) on delete cascade,
  school_id uuid not null,
  adjustment_id uuid,
  amount numeric(14, 2) not null,
  created_at timestamptz not null default now(),
  primary key (invoice_id, discount_rule_id)
);
alter table public.early_payment_applications enable row level security;
create policy early_payment_applications_read on public.early_payment_applications for select to authenticated
  using (public.has_permission(school_id, 'finance.view'));
grant select on public.early_payment_applications to authenticated;

create or replace function public._apply_early_payment(
  p_school uuid, p_invoice uuid, p_paid_on date, p_actor uuid
) returns int language plpgsql security definer set search_path = '' as $$
declare
  v_inv record; v_rule record; v_base numeric; v_d numeric; v_n int := 0; v_app uuid; v_adj uuid; v_bal numeric;
begin
  select * into v_inv from public.invoice_balances
    where school_id = p_school and invoice_id = p_invoice and status = 'issued';
  if not found or v_inv.due_on is null then return 0; end if;

  for v_rule in
    select * from public.discount_rules r
    where r.school_id = p_school and r.is_active and r.kind = 'early_payment'
      and (r.academic_year_id is null or r.academic_year_id = v_inv.academic_year_id)
      and p_paid_on <= v_inv.due_on - r.early_payment_days
      and not exists (select 1 from public.early_payment_applications a
                      where a.invoice_id = p_invoice and a.discount_rule_id = r.id)
    order by r.created_at, r.id
  loop
    select coalesce(sum(ii.amount), 0) into v_base from public.invoice_items ii
      where ii.school_id = p_school and ii.invoice_id = p_invoice
        and (v_rule.fee_category_ids is null or ii.fee_category_id = any (v_rule.fee_category_ids));
    v_d := case when v_rule.discount_type = 'percentage'
                then round(v_base * v_rule.discount_value / 100, 2) else v_rule.discount_value end;
    if v_rule.max_amount is not null then v_d := least(v_d, v_rule.max_amount); end if;

    select balance into v_bal from public.invoice_balances
      where school_id = p_school and invoice_id = p_invoice;
    -- only when what was paid already covers (amount due - discount)
    continue when v_d <= 0 or v_bal <= 0 or v_bal - v_d > 0;
    v_d := least(v_d, v_bal);

    insert into public.early_payment_applications (invoice_id, discount_rule_id, school_id, amount)
      values (p_invoice, v_rule.id, p_school, v_d)
      on conflict do nothing returning invoice_id into v_app;
    continue when v_app is null;
    insert into public.financial_adjustments (school_id, invoice_id, kind, direction, amount, reason, created_by)
      values (p_school, p_invoice, 'discount', 'decrease', v_d,
              left('Early-payment discount: ' || v_rule.name, 300), p_actor)
      returning id into v_adj;
    update public.early_payment_applications set adjustment_id = v_adj
      where invoice_id = p_invoice and discount_rule_id = v_rule.id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke all on function public._apply_early_payment(uuid, uuid, date, uuid) from public, anon, authenticated;

create or replace function public.payment_allocation_early_discount()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_paid_on date; v_actor uuid;
begin
  select p.received_on, p.recorded_by into v_paid_on, v_actor
    from public.payments p where p.school_id = new.school_id and p.id = new.payment_id;
  if v_paid_on is not null then
    perform public._apply_early_payment(new.school_id, new.invoice_id, v_paid_on, v_actor);
  end if;
  return null;
end $$;
drop trigger if exists payment_allocation_early_discount on public.payment_allocations;
create trigger payment_allocation_early_discount after insert on public.payment_allocations
  for each row execute function public.payment_allocation_early_discount();

-- H. Late fees: one application per invoice x rule x PERIOD (P1-10) ---------------
create table if not exists public.late_fee_applications (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  invoice_id uuid not null,
  rule_id uuid not null references public.late_fee_rules (id) on delete cascade,
  period_key text not null,
  period_start date not null,
  period_end date,
  amount numeric(14, 2) not null check (amount > 0),
  adjustment_id uuid,
  applied_on date not null,
  created_at timestamptz not null default now(),
  foreign key (school_id, invoice_id) references public.invoices (school_id, id) on delete restrict,
  unique (invoice_id, rule_id, period_key)          -- database-level idempotency
);
create index if not exists late_fee_applications_school_idx on public.late_fee_applications (school_id, invoice_id);
alter table public.late_fee_applications enable row level security;
create policy late_fee_applications_read on public.late_fee_applications for select to authenticated
  using (public.has_permission(school_id, 'finance.view'));
grant select on public.late_fee_applications to authenticated;

-- Legacy one-time penalties (reason 'Late fee: <rule> (applied ...)') keep their 'once' period.
insert into public.late_fee_applications
  (school_id, invoice_id, rule_id, period_key, period_start, amount, adjustment_id, applied_on)
select distinct on (a.invoice_id, r.id) a.school_id, a.invoice_id, r.id, 'once', a.created_at::date,
       a.amount, a.id, a.created_at::date
from public.financial_adjustments a
join public.late_fee_rules r on r.school_id = a.school_id and a.reason like 'Late fee: ' || r.name || '%'
where a.kind = 'penalty' and r.frequency = 'one_time'
order by a.invoice_id, r.id, a.created_at
on conflict do nothing;

create or replace function public._apply_late_fees(p_school uuid, p_actor uuid, p_on date)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_rule record; v_inv record; v_existing numeric(14, 2); v_penalty numeric(14, 2); v_base numeric;
  v_start date; v_idx int; v_key text; v_pstart date; v_pend date; v_app uuid; v_adj uuid; v_count int := 0;
begin
  for v_rule in
    select * from public.late_fee_rules
    where school_id = p_school and is_active
      and (academic_year_id is null or academic_year_id in (
        select id from public.academic_years where school_id = p_school and is_current))
    order by created_at, id
  loop
    for v_inv in
      select b.invoice_id, b.balance, b.due_on
      from public.invoice_balances b
      where b.school_id = p_school and b.status = 'issued'
        and b.balance > v_rule.min_overdue_balance
        and b.due_on is not null and b.due_on + v_rule.grace_days < p_on
      order by b.invoice_id
    loop
      v_start := v_inv.due_on + v_rule.grace_days + 1;       -- first penalised day
      if v_rule.frequency = 'one_time' then
        v_idx := 0; v_key := 'once'; v_pstart := v_start; v_pend := null;
      elsif v_rule.frequency = 'weekly' then
        v_idx := (p_on - v_start) / 7; v_key := 'weekly:' || v_idx;
        v_pstart := v_start + v_idx * 7; v_pend := v_pstart + 6;
      else
        v_idx := (extract(year from age(p_on, v_start)) * 12 + extract(month from age(p_on, v_start)))::int;
        v_key := 'monthly:' || v_idx;
        v_pstart := (v_start + make_interval(months => v_idx))::date;
        v_pend := (v_start + make_interval(months => v_idx + 1))::date - 1;
      end if;

      select coalesce(sum(a.amount), 0) into v_existing from public.financial_adjustments a
        where a.school_id = p_school and a.invoice_id = v_inv.invoice_id and a.kind = 'penalty'
          and a.reason like 'Late fee: ' || v_rule.name || '%';

      v_base := greatest(v_inv.balance - v_existing, 0);
      v_penalty := case when v_rule.penalty_type = 'fixed' then v_rule.penalty_value
                        else round(v_base * v_rule.penalty_value / 100, 2) end;
      if v_rule.max_penalty is not null then v_penalty := least(v_penalty, v_rule.max_penalty - v_existing); end if;
      continue when v_penalty <= 0;

      -- Claim the period FIRST; a concurrent/overlapping run conflicts and skips.
      insert into public.late_fee_applications
        (school_id, invoice_id, rule_id, period_key, period_start, period_end, amount, applied_on)
      values (p_school, v_inv.invoice_id, v_rule.id, v_key, v_pstart, v_pend, v_penalty, p_on)
      on conflict (invoice_id, rule_id, period_key) do nothing
      returning id into v_app;
      continue when v_app is null;

      insert into public.financial_adjustments (school_id, invoice_id, kind, direction, amount, reason, created_by)
      values (p_school, v_inv.invoice_id, 'penalty', 'increase', v_penalty,
              left('Late fee: ' || v_rule.name || ' (' || v_key || ', applied ' || p_on || ')', 300), p_actor)
      returning id into v_adj;
      update public.late_fee_applications set adjustment_id = v_adj where id = v_app;
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end $$;
revoke all on function public._apply_late_fees(uuid, uuid, date) from public, anon, authenticated;

create or replace function public.apply_late_fees(p_school uuid)
returns int language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return public._apply_late_fees(p_school, auth.uid(), current_date);
end $$;
grant execute on function public.apply_late_fees(uuid) to authenticated;

-- Scheduled entry point (cron runs it with the platform-admin identity).
create or replace function public.run_late_fees_all(p_on date default current_date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_school uuid; v_total int := 0; v_schools int := 0;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  for v_school in
    select distinct r.school_id from public.late_fee_rules r
    join public.schools s on s.id = r.school_id and s.status = 'active' where r.is_active
  loop
    v_total := v_total + public._apply_late_fees(v_school, auth.uid(), p_on);
    v_schools := v_schools + 1;
  end loop;
  return jsonb_build_object('schools', v_schools, 'penalties_applied', v_total, 'on', p_on);
end $$;
revoke all on function public.run_late_fees_all(date) from public, anon;
grant execute on function public.run_late_fees_all(date) to authenticated;
