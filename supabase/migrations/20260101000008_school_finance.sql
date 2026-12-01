-- ============================================================================
-- BATCH 8 — SCHOOL FINANCE
-- Money is NUMERIC(14,2) in the invoice currency (TZS by default; the currency
-- code is stored on every monetary header so more currencies can be added).
-- Integrity rules enforced in the database:
--   * invoices, payments, allocations, receipts, reversals and adjustments are
--     never deleted; they are corrected by reversal / adjustment records.
--   * all money movement goes through SECURITY DEFINER functions that check
--     permissions, lock rows, and run as one transaction.
--   * record_payment() is idempotent via (school_id, idempotency_key).
-- ============================================================================

alter table public.school_settings
  add column next_invoice_seq bigint not null default 1 check (next_invoice_seq >= 1),
  add column next_receipt_seq bigint not null default 1 check (next_receipt_seq >= 1);

create table public.fee_categories (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 80),
  code text check (code is null or char_length(code) <= 20),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create unique index fee_categories_name on public.fee_categories (school_id, lower(name));

create table public.fee_structures (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  academic_year_id uuid not null,
  class_id uuid,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  currency char(3) not null default 'TZS' check (currency ~ '^[A-Z]{3}$'),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id),
  foreign key (school_id, class_id) references public.classes (school_id, id),
  unique (school_id, id)
);
create index fee_structures_year_idx on public.fee_structures (school_id, academic_year_id);

create table public.fee_items (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  fee_structure_id uuid not null,
  fee_category_id uuid not null,
  term_id uuid, -- null = applies to every term invoice
  amount numeric(14, 2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  foreign key (school_id, fee_structure_id) references public.fee_structures (school_id, id) on delete cascade,
  foreign key (school_id, fee_category_id) references public.fee_categories (school_id, id),
  foreign key (school_id, term_id) references public.terms (school_id, id),
  unique (school_id, id)
);
create index fee_items_structure_idx on public.fee_items (school_id, fee_structure_id);

create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  invoice_number text not null,
  student_id uuid not null,
  academic_year_id uuid not null,
  term_id uuid,
  fee_structure_id uuid,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  issued_on date not null default current_date,
  due_on date,
  status text not null default 'issued' check (status in ('issued', 'void')),
  total_amount numeric(14, 2) not null check (total_amount >= 0),
  notes text check (notes is null or char_length(notes) <= 500),
  void_reason text,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  check (status <> 'void' or void_reason is not null),
  check (due_on is null or due_on >= issued_on),
  foreign key (school_id, student_id) references public.students (school_id, id),
  foreign key (school_id, academic_year_id) references public.academic_years (school_id, id),
  foreign key (school_id, term_id) references public.terms (school_id, id),
  foreign key (school_id, fee_structure_id) references public.fee_structures (school_id, id),
  unique (school_id, id),
  unique (school_id, invoice_number)
);
create unique index invoices_one_per_structure_term on public.invoices (
  school_id, student_id, fee_structure_id, coalesce(term_id, '00000000-0000-0000-0000-000000000000'::uuid)
) where status = 'issued' and fee_structure_id is not null;
create index invoices_student_idx on public.invoices (school_id, student_id, status);
create index invoices_due_idx on public.invoices (school_id, due_on) where status = 'issued';

create table public.invoice_items (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  invoice_id uuid not null,
  fee_category_id uuid,
  description text not null check (char_length(btrim(description)) between 1 and 200),
  amount numeric(14, 2) not null check (amount >= 0),
  foreign key (school_id, invoice_id) references public.invoices (school_id, id) on delete restrict,
  foreign key (school_id, fee_category_id) references public.fee_categories (school_id, id)
);
create index invoice_items_invoice_idx on public.invoice_items (school_id, invoice_id);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  student_id uuid not null,
  payer_name text check (payer_name is null or char_length(payer_name) <= 160),
  amount numeric(14, 2) not null check (amount > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  method text not null check (method in ('cash', 'bank_transfer', 'mobile_money', 'cheque')),
  reference text check (reference is null or char_length(btrim(reference)) between 2 and 100),
  received_on date not null default current_date,
  status text not null default 'confirmed' check (status in ('confirmed', 'reversed')),
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 100),
  recorded_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  foreign key (school_id, student_id) references public.students (school_id, id),
  unique (school_id, id),
  unique (school_id, idempotency_key),
  check (method = 'cash' or reference is not null)
);
-- The same bank / mobile-money transaction id can only be recorded once.
create unique index payments_unique_reference on public.payments (school_id, method, lower(reference))
  where reference is not null and method <> 'cash';
create index payments_student_idx on public.payments (school_id, student_id, received_on desc);
create index payments_received_idx on public.payments (school_id, received_on desc);

create table public.payment_allocations (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  payment_id uuid not null,
  invoice_id uuid not null,
  amount numeric(14, 2) not null check (amount > 0),
  created_at timestamptz not null default now(),
  foreign key (school_id, payment_id) references public.payments (school_id, id) on delete restrict,
  foreign key (school_id, invoice_id) references public.invoices (school_id, id) on delete restrict,
  unique (payment_id, invoice_id)
);
create index payment_allocations_invoice_idx on public.payment_allocations (school_id, invoice_id);

create table public.receipts (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  payment_id uuid not null,
  receipt_number text not null,
  issued_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  issued_at timestamptz not null default now(),
  foreign key (school_id, payment_id) references public.payments (school_id, id) on delete restrict,
  unique (payment_id),
  unique (school_id, receipt_number)
);

create table public.payment_reversals (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  payment_id uuid not null,
  kind text not null check (kind in ('reversal', 'refund')),
  reason text not null check (char_length(btrim(reason)) >= 5 and char_length(reason) <= 300),
  reversed_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  reversed_at timestamptz not null default now(),
  foreign key (school_id, payment_id) references public.payments (school_id, id) on delete restrict,
  unique (payment_id)
);

create table public.financial_adjustments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  invoice_id uuid not null,
  kind text not null check (kind in ('discount', 'waiver', 'penalty', 'correction')),
  direction text not null check (direction in ('decrease', 'increase')),
  amount numeric(14, 2) not null check (amount > 0),
  reason text not null check (char_length(btrim(reason)) >= 5 and char_length(reason) <= 300),
  created_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  check ((kind in ('discount', 'waiver') and direction = 'decrease') or (kind = 'penalty' and direction = 'increase') or kind = 'correction'),
  foreign key (school_id, invoice_id) references public.invoices (school_id, id) on delete restrict
);
create index financial_adjustments_invoice_idx on public.financial_adjustments (school_id, invoice_id);

create table public.expense_categories (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 80),
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create unique index expense_categories_name on public.expense_categories (school_id, lower(name));

create table public.expenses (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  category_id uuid not null,
  description text not null check (char_length(btrim(description)) between 2 and 300),
  vendor text check (vendor is null or char_length(vendor) <= 160),
  amount numeric(14, 2) not null check (amount > 0),
  currency char(3) not null default 'TZS' check (currency ~ '^[A-Z]{3}$'),
  incurred_on date not null default current_date,
  status text not null default 'recorded' check (status in ('recorded', 'voided')),
  void_reason text,
  recorded_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  check (status <> 'voided' or void_reason is not null),
  foreign key (school_id, category_id) references public.expense_categories (school_id, id)
);
create index expenses_school_date_idx on public.expenses (school_id, incurred_on desc);

-- ------------------------------------------------------- immutability guards --
create or replace function public.finance_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception '% is append-only; use a reversal or adjustment instead', tg_table_name using errcode = '42501';
end $$;

create trigger invoice_items_immutable before update or delete on public.invoice_items for each row execute function public.finance_immutable();
create trigger payment_allocations_immutable before update or delete on public.payment_allocations for each row execute function public.finance_immutable();
create trigger receipts_immutable before update or delete on public.receipts for each row execute function public.finance_immutable();
create trigger payment_reversals_immutable before update or delete on public.payment_reversals for each row execute function public.finance_immutable();
create trigger financial_adjustments_immutable before update or delete on public.financial_adjustments for each row execute function public.finance_immutable();

create or replace function public.payments_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Payments cannot be deleted; reverse them instead' using errcode = '42501';
  end if;
  if (new.school_id, new.student_id, new.amount, new.currency, new.method, new.reference, new.received_on,
      new.idempotency_key, new.recorded_by, new.payer_name)
     is distinct from
     (old.school_id, old.student_id, old.amount, old.currency, old.method, old.reference, old.received_on,
      old.idempotency_key, old.recorded_by, old.payer_name)
     or old.status = 'reversed' or new.status <> 'reversed' then
    raise exception 'A confirmed payment can only be moved to reversed' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger payments_guard before update or delete on public.payments for each row execute function public.payments_guard();

create or replace function public.invoices_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Invoices cannot be deleted; void them instead' using errcode = '42501';
  end if;
  if (new.school_id, new.invoice_number, new.student_id, new.total_amount, new.currency, new.issued_on, new.due_on)
     is distinct from
     (old.school_id, old.invoice_number, old.student_id, old.total_amount, old.currency, old.issued_on, old.due_on)
     or old.status = 'void' then
    raise exception 'An issued invoice can only be voided' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger invoices_guard before update or delete on public.invoices for each row execute function public.invoices_guard();

create or replace function public.expenses_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Expenses cannot be deleted; void them instead' using errcode = '42501';
  end if;
  if (new.school_id, new.category_id, new.description, new.vendor, new.amount, new.currency, new.incurred_on, new.recorded_by)
     is distinct from
     (old.school_id, old.category_id, old.description, old.vendor, old.amount, old.currency, old.incurred_on, old.recorded_by)
     or old.status = 'voided' then
    raise exception 'A recorded expense can only be voided' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger expenses_guard before update or delete on public.expenses for each row execute function public.expenses_guard();

do $$
declare t text;
begin
  foreach t in array array['invoices', 'payments', 'receipts', 'payment_reversals', 'financial_adjustments', 'expenses', 'fee_structures', 'fee_items'] loop
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.audit_row_change()', 'audit_' || t, t);
  end loop;
end $$;

-- ------------------------------------------------------------ access helpers --
create or replace function public.can_view_student_finance(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.has_permission(p_school, 'finance.view') or public.is_guardian_of(p_school, p_student);
$$;
create or replace function public.can_view_invoice(p_school uuid, p_invoice uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.invoices i where i.school_id = p_school and i.id = p_invoice
                 and public.can_view_student_finance(p_school, i.student_id));
$$;
create or replace function public.can_view_payment(p_school uuid, p_payment uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.payments p where p.school_id = p_school and p.id = p_payment
                 and public.can_view_student_finance(p_school, p.student_id));
$$;
revoke all on function public.can_view_student_finance(uuid, uuid), public.can_view_invoice(uuid, uuid), public.can_view_payment(uuid, uuid) from public;
grant execute on function public.can_view_student_finance(uuid, uuid), public.can_view_invoice(uuid, uuid), public.can_view_payment(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------- RLS --
alter table public.fee_categories enable row level security;
alter table public.fee_structures enable row level security;
alter table public.fee_items enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_items enable row level security;
alter table public.payments enable row level security;
alter table public.payment_allocations enable row level security;
alter table public.receipts enable row level security;
alter table public.payment_reversals enable row level security;
alter table public.financial_adjustments enable row level security;
alter table public.expense_categories enable row level security;
alter table public.expenses enable row level security;

do $$
declare t text;
begin
  foreach t in array array['fee_categories', 'fee_structures', 'fee_items'] loop
    execute format('create policy %I on public.%I for select to authenticated using (public.has_permission(school_id, %L) or public.has_permission(school_id, %L))',
      t || '_select', t, 'finance.view', 'finance.manage_fees');
    execute format('create policy %I on public.%I for all to authenticated using (public.has_permission(school_id, %L)) with check (public.has_permission(school_id, %L))',
      t || '_write', t, 'finance.manage_fees', 'finance.manage_fees');
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

create policy invoices_select on public.invoices for select to authenticated using (public.can_view_student_finance(school_id, student_id));
create policy invoice_items_select on public.invoice_items for select to authenticated using (public.can_view_invoice(school_id, invoice_id));
create policy payments_select on public.payments for select to authenticated using (public.can_view_student_finance(school_id, student_id));
create policy payment_allocations_select on public.payment_allocations for select to authenticated using (public.can_view_payment(school_id, payment_id));
create policy receipts_select on public.receipts for select to authenticated using (public.can_view_payment(school_id, payment_id));
create policy payment_reversals_select on public.payment_reversals for select to authenticated using (public.can_view_payment(school_id, payment_id));
create policy financial_adjustments_select on public.financial_adjustments for select to authenticated using (public.can_view_invoice(school_id, invoice_id));

create policy expense_categories_select on public.expense_categories for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.manage_expenses'));
create policy expense_categories_write on public.expense_categories for all to authenticated
  using (public.has_permission(school_id, 'finance.manage_expenses'))
  with check (public.has_permission(school_id, 'finance.manage_expenses'));
create policy expenses_select on public.expenses for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.manage_expenses'));
create policy expenses_insert on public.expenses for insert to authenticated
  with check (public.has_permission(school_id, 'finance.manage_expenses') and recorded_by = auth.uid());
create policy expenses_update on public.expenses for update to authenticated
  using (public.has_permission(school_id, 'finance.manage_expenses'))
  with check (public.has_permission(school_id, 'finance.manage_expenses'));

-- Money tables: read-only for API roles. Writes happen only in the functions below.
grant select on public.invoices, public.invoice_items, public.payments, public.payment_allocations,
  public.receipts, public.payment_reversals, public.financial_adjustments to authenticated;
grant select, insert, update, delete on public.expense_categories to authenticated;
grant select, insert on public.expenses to authenticated;
grant update (status, void_reason) on public.expenses to authenticated;

-- ------------------------------------------------------------ balances view --
-- security_invoker: the CALLER's RLS applies, so a parent only sees own children.
create view public.invoice_balances with (security_invoker = true) as
select
  i.id as invoice_id, i.school_id, i.invoice_number, i.student_id, i.academic_year_id, i.term_id,
  i.currency, i.issued_on, i.due_on, i.status, i.total_amount,
  coalesce(adj.increase, 0) as adjustments_increase,
  coalesce(adj.decrease, 0) as adjustments_decrease,
  coalesce(pay.paid, 0) as paid_amount,
  case when i.status = 'void' then 0
       else i.total_amount + coalesce(adj.increase, 0) - coalesce(adj.decrease, 0) end as amount_due,
  case when i.status = 'void' then 0
       else i.total_amount + coalesce(adj.increase, 0) - coalesce(adj.decrease, 0) - coalesce(pay.paid, 0) end as balance,
  case
    when i.status = 'void' then 'void'
    when i.total_amount + coalesce(adj.increase, 0) - coalesce(adj.decrease, 0) - coalesce(pay.paid, 0) <= 0 then 'paid'
    when i.due_on is not null and i.due_on < (now() at time zone 'Africa/Dar_es_Salaam')::date then 'overdue'
    when coalesce(pay.paid, 0) > 0 then 'partially_paid'
    else 'unpaid'
  end as payment_status
from public.invoices i
left join lateral (
  select sum(a.amount) filter (where a.direction = 'increase') as increase,
         sum(a.amount) filter (where a.direction = 'decrease') as decrease
  from public.financial_adjustments a where a.school_id = i.school_id and a.invoice_id = i.id
) adj on true
left join lateral (
  select sum(pa.amount) as paid
  from public.payment_allocations pa
  join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
  where pa.school_id = i.school_id and pa.invoice_id = i.id and p.status = 'confirmed'
) pay on true;
grant select on public.invoice_balances to authenticated;

-- ---------------------------------------------------------------- functions --
create or replace function public.generate_invoices(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date
) returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_struct record;
  v_total numeric(14, 2);
  v_student record;
  v_seq bigint;
  v_invoice uuid;
  v_count integer := 0;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select * into v_struct from public.fee_structures where school_id = p_school and id = p_fee_structure and is_active;
  if not found then raise exception 'Fee structure not found or inactive' using errcode = 'P0002'; end if;
  if p_term is not null and not exists (
    select 1 from public.terms where school_id = p_school and id = p_term and academic_year_id = v_struct.academic_year_id) then
    raise exception 'The term does not belong to the fee structure academic year' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_total from public.fee_items
    where school_id = p_school and fee_structure_id = p_fee_structure and (term_id is null or term_id = p_term);
  if v_total <= 0 then raise exception 'The fee structure has no billable items for this term' using errcode = '22023'; end if;

  for v_student in
    select s.id from public.students s
    join public.student_enrollments e on e.school_id = s.school_id and e.student_id = s.id
    where s.school_id = p_school and s.status = 'active' and e.status = 'enrolled'
      and e.academic_year_id = v_struct.academic_year_id
      and (v_struct.class_id is null or e.class_id = v_struct.class_id)
      and (p_student is null or s.id = p_student)
      and not exists (
        select 1 from public.invoices i where i.school_id = p_school and i.student_id = s.id
          and i.fee_structure_id = p_fee_structure and i.status = 'issued'
          and coalesce(i.term_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(p_term, '00000000-0000-0000-0000-000000000000'::uuid))
    order by s.id
  loop
    update public.school_settings set next_invoice_seq = next_invoice_seq + 1
      where school_id = p_school returning next_invoice_seq - 1 into v_seq;
    insert into public.invoices (school_id, invoice_number, student_id, academic_year_id, term_id, fee_structure_id, currency, due_on, total_amount)
    values (p_school, 'INV-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'), v_student.id,
            v_struct.academic_year_id, p_term, p_fee_structure, v_struct.currency, p_due_on, v_total)
    returning id into v_invoice;
    insert into public.invoice_items (school_id, invoice_id, fee_category_id, description, amount)
    select p_school, v_invoice, fi.fee_category_id, fc.name, fi.amount
    from public.fee_items fi join public.fee_categories fc on fc.school_id = fi.school_id and fc.id = fi.fee_category_id
    where fi.school_id = p_school and fi.fee_structure_id = p_fee_structure and (fi.term_id is null or fi.term_id = p_term);
    v_count := v_count + 1;
  end loop;
  perform public.write_audit(p_school, 'finance.invoices_generated', 'fee_structures', p_fee_structure::text, jsonb_build_object('count', v_count));
  return v_count;
end $$;

create or replace function public.record_payment(
  p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text,
  p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_existing record;
  v_currency text;
  v_remaining numeric(14, 2);
  v_allocs jsonb := '[]'::jsonb;
  v_inv record;
  v_take numeric(14, 2);
  v_payment uuid;
  v_seq bigint;
  v_item jsonb;
begin
  if not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Amount must be positive with at most 2 decimals' using errcode = '22023';
  end if;
  if p_method not in ('cash', 'bank_transfer', 'mobile_money', 'cheque') then
    raise exception 'Invalid payment method' using errcode = '22023';
  end if;
  if p_method <> 'cash' and char_length(btrim(coalesce(p_reference, ''))) < 2 then
    raise exception 'A transaction reference is required for this payment method' using errcode = '22023';
  end if;
  if char_length(coalesce(p_idempotency_key, '')) < 8 then
    raise exception 'Idempotency key is required' using errcode = '22023';
  end if;

  -- Serialise duplicate submissions of the same key so the second one returns the first result.
  perform pg_advisory_xact_lock(hashtextextended(p_school::text || ':' || p_idempotency_key, 0));
  select id, student_id, amount into v_existing from public.payments
    where school_id = p_school and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.student_id <> p_student or v_existing.amount <> p_amount then
      raise exception 'Idempotency key was already used for a different payment' using errcode = '22023';
    end if;
    return v_existing.id;
  end if;

  if not exists (select 1 from public.students where school_id = p_school and id = p_student) then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;
  select currency into v_currency from public.school_settings where school_id = p_school;

  perform 1 from public.invoices i
    where i.school_id = p_school and i.student_id = p_student and i.status = 'issued'
      and (p_invoice is null or i.id = p_invoice)
    order by i.id for update;

  v_remaining := p_amount;
  for v_inv in
    select b.invoice_id, b.balance from public.invoice_balances b
    where b.school_id = p_school and b.student_id = p_student and b.status = 'issued' and b.balance > 0
      and b.currency = v_currency and (p_invoice is null or b.invoice_id = p_invoice)
    order by b.due_on nulls last, b.issued_on, b.invoice_number
  loop
    exit when v_remaining <= 0;
    v_take := least(v_inv.balance, v_remaining);
    v_allocs := v_allocs || jsonb_build_object('invoice_id', v_inv.invoice_id, 'amount', v_take);
    v_remaining := v_remaining - v_take;
  end loop;
  if v_remaining > 0 then
    raise exception 'Payment exceeds the outstanding balance by %', v_remaining using errcode = '22023';
  end if;

  insert into public.payments (school_id, student_id, payer_name, amount, currency, method, reference, received_on, idempotency_key, recorded_by)
  values (p_school, p_student, nullif(btrim(p_payer_name), ''), p_amount, v_currency, p_method, nullif(btrim(p_reference), ''),
          coalesce(p_received_on, current_date), p_idempotency_key, auth.uid())
  returning id into v_payment;

  for v_item in select * from jsonb_array_elements(v_allocs) loop
    insert into public.payment_allocations (school_id, payment_id, invoice_id, amount)
    values (p_school, v_payment, (v_item ->> 'invoice_id')::uuid, (v_item ->> 'amount')::numeric);
  end loop;

  update public.school_settings set next_receipt_seq = next_receipt_seq + 1
    where school_id = p_school returning next_receipt_seq - 1 into v_seq;
  insert into public.receipts (school_id, payment_id, receipt_number, issued_by)
  values (p_school, v_payment, 'RCT-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'), auth.uid());
  return v_payment;
end $$;

create or replace function public.reverse_payment(p_school uuid, p_payment uuid, p_kind text, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
begin
  if not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind not in ('reversal', 'refund') then raise exception 'Invalid kind' using errcode = '22023'; end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  select status into v_status from public.payments where school_id = p_school and id = p_payment for update;
  if v_status is null then raise exception 'Payment not found' using errcode = 'P0002'; end if;
  if v_status = 'reversed' then raise exception 'Payment is already reversed' using errcode = '22023'; end if;
  update public.payments set status = 'reversed' where school_id = p_school and id = p_payment;
  insert into public.payment_reversals (school_id, payment_id, kind, reason, reversed_by)
  values (p_school, p_payment, p_kind, btrim(p_reason), auth.uid());
end $$;

create or replace function public.adjust_invoice(p_school uuid, p_invoice uuid, p_kind text, p_direction text, p_amount numeric, p_reason text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_balance numeric(14, 2);
  v_status text;
  v_id uuid;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind = 'waiver' and not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Waivers require approval permission' using errcode = '42501';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Amount must be positive with at most 2 decimals' using errcode = '22023';
  end if;
  select status into v_status from public.invoices where school_id = p_school and id = p_invoice for update;
  if v_status is null then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if v_status = 'void' then raise exception 'Invoice is void' using errcode = '22023'; end if;
  select balance into v_balance from public.invoice_balances where school_id = p_school and invoice_id = p_invoice;
  if p_direction = 'decrease' and p_amount > v_balance then
    raise exception 'Reduction exceeds the outstanding balance (%)', v_balance using errcode = '22023';
  end if;
  insert into public.financial_adjustments (school_id, invoice_id, kind, direction, amount, reason, created_by)
  values (p_school, p_invoice, p_kind, p_direction, p_amount, btrim(p_reason), auth.uid())
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.void_invoice(p_school uuid, p_invoice uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  select status into v_status from public.invoices where school_id = p_school and id = p_invoice for update;
  if v_status is null then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if v_status = 'void' then raise exception 'Invoice is already void' using errcode = '22023'; end if;
  if exists (
    select 1 from public.payment_allocations pa join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
    where pa.school_id = p_school and pa.invoice_id = p_invoice and p.status = 'confirmed') then
    raise exception 'The invoice has confirmed payments. Reverse them first.' using errcode = '22023';
  end if;
  update public.invoices set status = 'void', void_reason = btrim(p_reason) where school_id = p_school and id = p_invoice;
end $$;

revoke all on function public.generate_invoices(uuid, uuid, uuid, uuid, date),
  public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid),
  public.reverse_payment(uuid, uuid, text, text),
  public.adjust_invoice(uuid, uuid, text, text, numeric, text),
  public.void_invoice(uuid, uuid, text) from public;
grant execute on function public.generate_invoices(uuid, uuid, uuid, uuid, date),
  public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid),
  public.reverse_payment(uuid, uuid, text, text),
  public.adjust_invoice(uuid, uuid, text, text, numeric, text),
  public.void_invoice(uuid, uuid, text) to authenticated;
