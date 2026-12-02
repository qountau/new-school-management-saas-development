-- ============================================================================
-- Batch 15 — Billing automation and payment integrity
--
-- A. Automatic invoicing from class fee structures
--      * school_settings.auto_invoicing / invoice_due_days
--      * generate_invoices_core()           shared engine (no permission check, internal)
--      * generate_term_invoices(school, term)  one click: every class, every student
--      * run_auto_invoicing()               called daily by the cron route
--      * trigger on student_enrollments     a newly enrolled student is billed at once
-- B. Payment integrity
--      * normalize_payment_reference()      strict bank / mobile-money / cheque reference rules
--      * record_payment()                   uses it; reference is stored normalised
--      * payment_verifications + verify_payment()   second-person check (maker-checker)
-- ============================================================================

alter table public.school_settings
  add column if not exists auto_invoicing boolean not null default true,
  add column if not exists invoice_due_days int not null default 14 check (invoice_due_days between 0 and 120);

-- ---- A. invoicing engine -------------------------------------------------------
create or replace function public.generate_invoices_core(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date
) returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_struct record; v_total numeric(14, 2); v_student record; v_seq bigint; v_invoice uuid; v_count integer := 0;
begin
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
  return v_count;
end $$;

-- The existing manual entry point keeps its signature and its permission check.
create or replace function public.generate_invoices(
  p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date
) returns integer language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  v_count := public.generate_invoices_core(p_school, p_fee_structure, p_term, p_student, p_due_on);
  perform public.write_audit(p_school, 'finance.invoices_generated', 'fee_structures', p_fee_structure::text, jsonb_build_object('count', v_count));
  return v_count;
end $$;

-- Every active fee structure of the term's academic year, every enrolled student, skipping existing invoices.
create or replace function public.generate_term_invoices_core(p_school uuid, p_term uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare t record; fs record; v_due int; v_count integer := 0; v_billable numeric;
begin
  select id, academic_year_id, starts_on into t from public.terms where school_id = p_school and id = p_term;
  if not found then raise exception 'Term not found' using errcode = 'P0002'; end if;
  select invoice_due_days into v_due from public.school_settings where school_id = p_school;
  for fs in select id from public.fee_structures where school_id = p_school and academic_year_id = t.academic_year_id and is_active order by id loop
    select coalesce(sum(amount), 0) into v_billable from public.fee_items
      where school_id = p_school and fee_structure_id = fs.id and (term_id is null or term_id = p_term);
    continue when v_billable <= 0;
    v_count := v_count + public.generate_invoices_core(p_school, fs.id, p_term, null,
                 greatest(current_date, t.starts_on) + coalesce(v_due, 14));
  end loop;
  return v_count;
end $$;

create or replace function public.generate_term_invoices(p_school uuid, p_term uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  v_count := public.generate_term_invoices_core(p_school, p_term);
  perform public.write_audit(p_school, 'finance.term_invoices_generated', 'terms', p_term::text, jsonb_build_object('count', v_count));
  return v_count;
end $$;

-- Daily job: bills every active school that has auto_invoicing on, for any term that starts within
-- 7 days or is running. Safe to run any number of times (existing invoices are skipped).
create or replace function public.run_auto_invoicing() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r record; v_n integer; v_schools integer := 0; v_invoices integer := 0; v_failed integer := 0;
begin
  for r in
    select s.id as school_id, t.id as term_id
    from public.schools s
    join public.school_settings st on st.school_id = s.id and st.auto_invoicing
    join public.terms t on t.school_id = s.id and current_date between t.starts_on - 7 and t.ends_on
    where s.status = 'active'
    order by s.id, t.starts_on
  loop
    begin
      v_n := public.generate_term_invoices_core(r.school_id, r.term_id);
      v_invoices := v_invoices + v_n;
      if v_n > 0 then v_schools := v_schools + 1; end if;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'auto invoicing failed for school % term %: %', r.school_id, r.term_id, sqlerrm;
    end;
  end loop;
  return jsonb_build_object('schools_billed', v_schools, 'invoices', v_invoices, 'failed', v_failed, 'ran_at', now());
end $$;

-- A student who is enrolled gets this term's invoices straight away (never blocks enrolment).
create or replace function public.auto_invoice_on_enrollment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_set record; t record; fs record; v_billable numeric;
begin
  select auto_invoicing, invoice_due_days into v_set from public.school_settings where school_id = new.school_id;
  if not found or not v_set.auto_invoicing then return new; end if;
  begin
    for t in select id, starts_on from public.terms
             where school_id = new.school_id and academic_year_id = new.academic_year_id
               and current_date between starts_on - 7 and ends_on loop
      for fs in select id from public.fee_structures
                where school_id = new.school_id and academic_year_id = new.academic_year_id and is_active
                  and (class_id is null or class_id = new.class_id) loop
        select coalesce(sum(amount), 0) into v_billable from public.fee_items
          where school_id = new.school_id and fee_structure_id = fs.id and (term_id is null or term_id = t.id);
        continue when v_billable <= 0;
        perform public.generate_invoices_core(new.school_id, fs.id, t.id, new.student_id,
                  greatest(current_date, t.starts_on) + v_set.invoice_due_days);
      end loop;
    end loop;
  exception when others then
    raise warning 'auto invoicing skipped for student %: %', new.student_id, sqlerrm;
  end;
  return new;
end $$;
drop trigger if exists student_enrollments_auto_invoice on public.student_enrollments;
create trigger student_enrollments_auto_invoice after insert or update of status on public.student_enrollments
  for each row when (new.status = 'enrolled') execute function public.auto_invoice_on_enrollment();

-- ---- B. payment integrity ------------------------------------------------------
-- Returns the reference in canonical form (upper case, no spaces) or raises a message the bursar can act on.
create or replace function public.normalize_payment_reference(p_method text, p_ref text) returns text
language plpgsql immutable set search_path = '' as $$
declare r text := upper(regexp_replace(btrim(coalesce(p_ref, '')), '\s+', '', 'g'));
begin
  if p_method = 'cash' then
    if r = '' then return null; end if;
    if r !~ '^[A-Z0-9][A-Z0-9/-]{1,29}$' then
      raise exception 'The receipt-book number may only contain letters, numbers, / and -' using errcode = '22023';
    end if;
    return r;
  end if;
  if r = '' then
    raise exception 'A valid % reference is required to record this payment', replace(p_method, '_', ' ') using errcode = '22023';
  end if;
  if p_method = 'mobile_money' and r !~ '^[A-Z0-9][A-Z0-9-]{7,29}$' then
    raise exception 'Enter the mobile-money transaction ID exactly as in the confirmation message (8 to 30 letters or numbers)' using errcode = '22023';
  elsif p_method = 'bank_transfer' and r !~ '^[A-Z0-9][A-Z0-9/-]{5,29}$' then
    raise exception 'Enter the bank slip or transfer reference exactly as printed (6 to 30 characters)' using errcode = '22023';
  elsif p_method = 'cheque' and r !~ '^[A-Z0-9]{4,20}$' then
    raise exception 'Enter the cheque number (4 to 20 letters or numbers)' using errcode = '22023';
  end if;
  -- Obvious placeholders are not receipts.
  if r ~ '^(.)\1+$' or r ~ '^(0123|1234|2345|3456|4567|5678|6789|9876|8765)' or r ~ '(TEST|FAKE|DUMMY|SAMPLE|XXXX|NULL|NONE)' then
    raise exception 'That reference looks like a placeholder. Enter the real transaction reference' using errcode = '22023';
  end if;
  return r;
end $$;

create table if not exists public.payment_verifications (
  payment_id uuid primary key references public.payments (id) on delete restrict,
  school_id uuid not null references public.schools (id) on delete cascade,
  verified_by uuid not null references auth.users (id) on delete restrict,
  verified_at timestamptz not null default now(),
  note text check (note is null or char_length(note) <= 300)
);
create index if not exists payment_verifications_school_idx on public.payment_verifications (school_id, verified_at desc);
alter table public.payment_verifications enable row level security;
alter table public.payment_verifications force row level security;
drop policy if exists payment_verifications_select on public.payment_verifications;
create policy payment_verifications_select on public.payment_verifications for select to authenticated
  using (public.has_permission(school_id, 'finance.view'));
grant select on public.payment_verifications to authenticated;

-- record_payment: same contract, stricter reference rules, gateway payments are verified by the gateway.
create or replace function public.record_payment(
  p_school uuid, p_student uuid, p_amount numeric, p_method text, p_reference text,
  p_received_on date, p_payer_name text, p_idempotency_key text, p_invoice uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_existing record; v_currency text; v_remaining numeric(14, 2); v_allocs jsonb := '[]'::jsonb;
  v_inv record; v_take numeric(14, 2); v_payment uuid; v_seq bigint; v_item jsonb; v_ref text;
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
  v_ref := public.normalize_payment_reference(p_method, p_reference);
  if char_length(coalesce(p_idempotency_key, '')) < 8 then
    raise exception 'Idempotency key is required' using errcode = '22023';
  end if;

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
  if v_ref is not null and exists (select 1 from public.payments where school_id = p_school and method = p_method and lower(reference) = lower(v_ref)) then
    raise exception 'That % reference has already been used for another payment', replace(p_method, '_', ' ') using errcode = '22023';
  end if;
  select currency into v_currency from public.school_settings where school_id = p_school;

  perform 1 from public.invoices i
    where i.school_id = p_school and i.student_id = p_student and i.status = 'issued' and (p_invoice is null or i.id = p_invoice)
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
  values (p_school, p_student, nullif(btrim(p_payer_name), ''), p_amount, v_currency, p_method, v_ref,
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

  -- Online payments are confirmed by the gateway itself, so they need no manual second check.
  if p_idempotency_key like 'gwo:%' then
    insert into public.payment_verifications (payment_id, school_id, verified_by, note)
    values (v_payment, p_school, auth.uid(), 'Confirmed by the payment gateway');
  end if;
  return v_payment;
end $$;

-- A second person confirms the payment against the bank / mobile-money statement.
-- The person who recorded it cannot verify it, unless they hold the school_owner role.
create or replace function public.verify_payment(p_school uuid, p_payment uuid, p_note text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v_pay record;
begin
  if not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select id, recorded_by, status into v_pay from public.payments where school_id = p_school and id = p_payment;
  if not found then raise exception 'Payment not found' using errcode = 'P0002'; end if;
  if v_pay.status = 'reversed' then raise exception 'A reversed payment cannot be verified' using errcode = '55000'; end if;
  if v_pay.recorded_by = auth.uid() and not ('school_owner' = any (public.my_role_keys(p_school))) then
    raise exception 'A different person must verify a payment you recorded' using errcode = '55000';
  end if;
  insert into public.payment_verifications (payment_id, school_id, verified_by, note)
  values (p_payment, p_school, auth.uid(), nullif(btrim(coalesce(p_note, '')), ''))
  on conflict (payment_id) do nothing;
  if not found then raise exception 'This payment is already verified' using errcode = '55000'; end if;
  perform public.write_audit(p_school, 'finance.payment_verified', 'payments', p_payment::text, '{}'::jsonb);
end $$;

revoke all on function public.generate_invoices_core(uuid, uuid, uuid, uuid, date), public.generate_term_invoices_core(uuid, uuid),
  public.run_auto_invoicing(), public.auto_invoice_on_enrollment() from public;
revoke all on function public.generate_invoices(uuid, uuid, uuid, uuid, date), public.generate_term_invoices(uuid, uuid),
  public.normalize_payment_reference(text, text), public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid),
  public.verify_payment(uuid, uuid, text) from public;
grant execute on function public.generate_invoices(uuid, uuid, uuid, uuid, date), public.generate_term_invoices(uuid, uuid),
  public.normalize_payment_reference(text, text), public.record_payment(uuid, uuid, numeric, text, text, date, text, text, uuid),
  public.verify_payment(uuid, uuid, text) to authenticated;

-- ---- C. settings + platform plan billing --------------------------------------
create or replace function public.set_invoicing_settings(p_school uuid, p_auto boolean, p_due_days int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_due_days is null or p_due_days not between 0 and 120 then
    raise exception 'Payment deadline must be between 0 and 120 days' using errcode = '22023';
  end if;
  update public.school_settings set auto_invoicing = coalesce(p_auto, false), invoice_due_days = p_due_days where school_id = p_school;
  perform public.write_audit(p_school, 'finance.invoicing_settings_changed', 'school_settings', p_school::text,
    jsonb_build_object('auto_invoicing', coalesce(p_auto, false), 'due_days', p_due_days));
end $$;

-- Platform owner records that a school paid its ShuleDesk plan fee and extends the subscription.
create or replace function public.platform_record_plan_payment(
  p_school uuid, p_months int, p_amount numeric, p_method text, p_reference text
) returns date language plpgsql security definer set search_path = '' as $$
declare s public.school_subscriptions%rowtype; v_ref text; v_to date;
begin
  perform public.platform_assert_admin();
  if p_months is null or p_months not between 1 and 24 then raise exception 'Months must be between 1 and 24' using errcode = '22023'; end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Amount must be positive with at most 2 decimals' using errcode = '22023';
  end if;
  if p_method not in ('cash', 'bank_transfer', 'mobile_money', 'cheque') then raise exception 'Invalid payment method' using errcode = '22023'; end if;
  v_ref := public.normalize_payment_reference(p_method, p_reference);
  select * into s from public.school_subscriptions where school_id = p_school for update;
  if not found then raise exception 'This school has no subscription yet. Choose a plan first' using errcode = 'P0002'; end if;
  if s.plan_key = 'trial' then raise exception 'Move the school off the Trial plan before recording a payment' using errcode = '55000'; end if;
  if v_ref is not null and exists (select 1 from public.platform_plan_payments where method = p_method and lower(reference) = lower(v_ref)) then
    raise exception 'That reference has already been recorded' using errcode = '22023';
  end if;
  v_to := (greatest(coalesce(s.renews_on, current_date), current_date) + make_interval(months => p_months))::date;
  update public.school_subscriptions set status = 'active', renews_on = v_to, changed_by = auth.uid(), changed_at = now() where school_id = p_school;
  insert into public.platform_plan_payments (school_id, plan_key, months, amount, method, reference, paid_through, recorded_by)
  values (p_school, s.plan_key, p_months, p_amount, p_method, v_ref, v_to, auth.uid());
  perform public.write_audit(p_school, 'platform.plan_payment_recorded', 'school_subscriptions', p_school::text,
    jsonb_build_object('months', p_months, 'amount', p_amount::text, 'method', p_method, 'paid_through', v_to::text));
  return v_to;
end $$;

revoke all on function public.set_invoicing_settings(uuid, boolean, int), public.platform_record_plan_payment(uuid, int, numeric, text, text) from public;
grant execute on function public.set_invoicing_settings(uuid, boolean, int), public.platform_record_plan_payment(uuid, int, numeric, text, text) to authenticated;
