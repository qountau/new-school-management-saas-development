-- ============================================================================
-- Section 1 / cycle R4 — finding S1-015
--
-- A holder of finance.record_payment could void ANY issued invoice of the
-- school, including one that already carries confirmed payments, or one with an
-- active installment plan. Two money holes follow:
--
--  1. void_invoice() only blocks invoices whose payments are still 'confirmed';
--     once a payment is reversed (refund done), the block disappears, yet the
--     reverse does not release the allocation from the invoice. Voiding then
--     silently forgives the outstanding balance while the refunded money and
--     its receipt stay in the ledger.
--  2. installments_sum_check() sums the plan against invoices.total_amount and
--     ignores payments and the new 'void' status, so a voided invoice keeps an
--     active installment schedule that still asks parents for money.
--
-- Proven before the fix (see tests/db/section1-cycle-r4.test.mjs):
--   void_invoice(issued invoice that has a payment)          -> allowed
--   cancel_installment_plan + create_installment_plan again   -> rebuild lacks
--     the already paid amount (schedule 3 x 100000 on a 100000 invoice)
--
-- The fix: voiding is only legal while nothing has ever been allocated to the
-- invoice, and an installment plan can never cover less than the invoice total.
-- ============================================================================

create or replace function public.void_invoice(p_school uuid, p_invoice uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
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

  -- ANY allocation, including the allocations of reversed/refunded payments,
  -- means money touched this invoice: correct it with an adjustment instead.
  if exists (
    select 1
    from public.payment_allocations pa
    join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
    where pa.school_id = p_school and pa.invoice_id = p_invoice
  ) then
    raise exception 'The invoice has payment history. Reverse or adjust it instead of voiding.' using errcode = '22023';
  end if;

  if exists (
    select 1 from public.installment_schedules
    where school_id = p_school and invoice_id = p_invoice
  ) then
    raise exception 'Cancel the installment plan before voiding the invoice.' using errcode = '22023';
  end if;

  update public.invoices set status = 'void', void_reason = btrim(p_reason)
   where school_id = p_school and id = p_invoice;
end $function$;

-- The plan must always add up to the whole invoice, and a voided invoice cannot
-- keep asking for installments.
create or replace function public.installments_sum_check()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare v_inv uuid; v_school uuid; v_n int; v_sum numeric; v_total numeric; v_status text;
begin
  v_inv := coalesce(new.invoice_id, old.invoice_id);
  v_school := coalesce(new.school_id, old.school_id);
  select count(*), coalesce(sum(amount), 0) into v_n, v_sum
    from public.installment_schedules where school_id = v_school and invoice_id = v_inv;
  if v_n = 0 then return null; end if;
  select total_amount, status into v_total, v_status
    from public.invoices where school_id = v_school and id = v_inv;
  if v_total is null then return null; end if;
  if v_status = 'void' then
    raise exception 'A voided invoice cannot have an installment plan' using errcode = '23514';
  end if;
  if v_sum <> v_total then
    raise exception 'Installments (%) must add up exactly to the invoice total (%)', v_sum, v_total
      using errcode = '23514';
  end if;
  return null;
end $function$;
