-- ============================================================================
-- Section 1 / cycle R4 — finding S1-019
--
-- adjust_invoice() accepted an unlimited number of manual 'penalty' increases on
-- the same invoice, and create_installment_plan()/cancel_installment_plan() sized
-- and rebuilt plans from invoices.total_amount without looking at what had
-- already been paid. Proven before the fix on a TZS 100 000 invoice:
--
--   adjust_invoice(...,'penalty','increase',100000,'Late fee')  x3   -> all OK
--   invoice_balances.balance                                        -> 350000.00
--   create_installment_plan(...,2,...)                              -> 2 x 50000
--   record_payment(50000)  then cancel + create_installment_plan(3) -> 3 x 33333.34
--   (the 50 000 already paid is not represented anywhere in the schedule)
--
-- Consequences: a bursar (or a compromised bursar account) can inflate a family's
-- debt without limit and can silently rewrite a payment plan after money arrived,
-- so the family is chased for the full amount again.
--
-- Fix: manual penalties stay a small, reviewable correction (bounded relative to
-- what is still owed, one per reason per day), and installment plans are frozen
-- once any payment has been allocated to the invoice.
-- ============================================================================

create or replace function public.adjust_invoice(p_school uuid, p_invoice uuid, p_kind text, p_direction text, p_amount numeric, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_balance numeric(14, 2);
  v_status text;
  v_id uuid;
  v_principal numeric(14, 2);
  v_penalties numeric(14, 2);
  v_cap numeric(14, 2);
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
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  select status, total_amount into v_status, v_principal
    from public.invoices where school_id = p_school and id = p_invoice for update;
  if v_status is null then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if v_status = 'void' then raise exception 'Invoice is void' using errcode = '22023'; end if;
  select balance into v_balance from public.invoice_balances where school_id = p_school and invoice_id = p_invoice;
  if p_direction = 'decrease' and p_amount > v_balance then
    raise exception 'Reduction exceeds the outstanding balance (%)', v_balance using errcode = '22023';
  end if;

  -- Late fees belong to the rule engine (apply_late_fees) which is idempotent
  -- per period. A hand-written penalty is a correction and stays bounded.
  if p_kind = 'penalty' then
    if exists (
      select 1 from public.financial_adjustments a
      where a.school_id = p_school and a.invoice_id = p_invoice
        and a.kind = 'penalty'
        and lower(btrim(a.reason)) = lower(btrim(p_reason))
        and a.created_at::date = current_date
    ) then
      raise exception 'A penalty with this reason was already recorded on this invoice today' using errcode = '23505';
    end if;
    select coalesce(sum(a.amount), 0) into v_penalties
      from public.financial_adjustments a
     where a.school_id = p_school and a.invoice_id = p_invoice and a.kind = 'penalty';
    -- Bounded by the invoice principal, never by the running balance (which the
    -- penalties themselves inflate, letting each round raise its own ceiling).
    v_cap := greatest(round(v_principal * 0.5, 2), 1000);
    if v_penalties + p_amount > v_cap then
      raise exception 'Manual penalties (%) would exceed the cap of % for this invoice', v_penalties + p_amount, v_cap
        using errcode = '22023',
              hint = 'Use late-fee rules for recurring penalties; manual penalties are for small corrections.';
    end if;
  end if;

  insert into public.financial_adjustments (school_id, invoice_id, kind, direction, amount, reason, created_by)
  values (p_school, p_invoice, p_kind, p_direction, p_amount, btrim(p_reason), auth.uid())
  returning id into v_id;
  return v_id;
end $function$;

create or replace function public.create_installment_plan(p_school uuid, p_invoice uuid, p_count integer, p_first_due date, p_interval_days integer default 30)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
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
  -- A schedule can only describe money that has not moved yet: the sum check
  -- compares it with invoices.total_amount, which ignores payments.
  if exists (select 1 from public.payment_allocations where school_id = p_school and invoice_id = p_invoice) then
    raise exception 'Payments are already allocated to this invoice; an installment plan cannot be (re)built' using errcode = '22023';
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
end $function$;

create or replace function public.cancel_installment_plan(p_school uuid, p_invoice uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare v_n int;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if exists (select 1 from public.payment_allocations where school_id = p_school and invoice_id = p_invoice) then
    raise exception 'Payments are already allocated to this invoice; its installment plan is frozen' using errcode = '22023';
  end if;
  with d as (delete from public.installment_schedules
             where school_id = p_school and invoice_id = p_invoice returning 1)
  select count(*) into v_n from d;
  if v_n > 0 then
    perform public.write_audit(p_school, 'finance.installment_plan_cancelled', 'invoices', p_invoice::text,
      jsonb_build_object('installments', v_n));
  end if;
  return v_n;
end $function$;
