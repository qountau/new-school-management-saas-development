-- ============================================================================
-- Section 6, cycle 15 — a reversed payment froze the invoice's payment plan for good (S6-19)
--
-- MEASURED end to end as real actors on a `standard` school created through
-- platform_create_school (owner, accountant, headmaster), fixture in a rolled-back
-- transaction:
--
--   1. invoice generated            100,000.00, unpaid
--   2. record_payment 40,000 cash   balance 60,000.00, overdue
--   3. reverse_payment (headmaster) balance 100,000.00, paid_amount 0.00
--
--   so far so good — the balance view joins payments with status = 'confirmed', so
--   the reversed payment correctly stops counting as money received, and the
--   finance overview's `collected` correctly drops to 0. The suspicion that the
--   invoice would stay "paid" was WRONG, and nothing here changes that path.
--
-- What was broken is the allocation row. `reverse_payment` marks the payment
-- `reversed` and writes `payment_reversals`, but leaves its `payment_allocations`
-- row in place, and two guards test for the EXISTENCE of an allocation rather than
-- for money that actually moved:
--
--   create_installment_plan   REFUSED 22023 "Payments are already allocated to this
--                             invoice; an installment plan cannot be (re)built"
--   cancel_installment_plan   REFUSED 22023 "...; its installment plan is frozen"
--
--   control, same school, a clean invoice: create_installment_plan ACCEPTED.
--
-- So a family who paid by cheque, had it bounce, and then asked for a payment plan
-- was refused on account of money the school does not hold — and the only other
-- route (`void_invoice`) is refused for the same reason. The invoice was 100%
-- outstanding and nothing could be done with it.
--
-- The fix follows the functions' own stated intent. create_installment_plan's
-- comment reads "a schedule can only describe money that has not moved yet", and
-- cancel's guard protects a plan that has real money recorded against it. Money
-- that has moved is a CONFIRMED allocation; a reversed or refunded payment's
-- allocation is not. Both guards now say exactly that.
--
-- DELIBERATELY NOT CHANGED: `void_invoice`. Its guard also counts reversed
-- payments, but its own comment says so on purpose ("ANY allocation, including the
-- allocations of reversed/refunded payments, means money touched this invoice:
-- correct it with an adjustment instead"), it has a documented alternative, and
-- tests/db/section2-money-integrity.test.mjs pins it. Narrowing it would be a
-- policy decision for the owner, not a bug fix, so it is recorded in the ledger
-- rather than changed here.
-- ============================================================================

create or replace function public.create_installment_plan(
  p_school uuid, p_invoice uuid, p_count integer, p_first_due date, p_interval_days integer default 30
)
returns integer language plpgsql security definer set search_path = '' as $function$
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
  -- compares it with invoices.total_amount, which ignores payments. Money that has
  -- moved is a CONFIRMED allocation — a reversed or refunded payment left its
  -- allocation behind but returned the money, so it must not freeze the invoice
  -- (S6-19: measured as an invoice with a 100% balance and no way to plan it).
  if exists (
    select 1
    from public.payment_allocations pa
    join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
    where pa.school_id = p_school and pa.invoice_id = p_invoice and p.status = 'confirmed'
  ) then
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
returns integer language plpgsql security definer set search_path = '' as $function$
declare v_n int;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  -- Frozen only by money that actually moved (S6-19): a plan whose payments were
  -- all reversed holds nothing, and cancelling it is how the school recovers.
  if exists (
    select 1
    from public.payment_allocations pa
    join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
    where pa.school_id = p_school and pa.invoice_id = p_invoice and p.status = 'confirmed'
  ) then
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
