-- S2-019: automatically generated invoices were never attributed.
--
-- _invoice_engine() is reached from two entirely different callers:
--   * the human path  -- generate_invoices(...) / generate_term_invoices(...),
--     where auth.uid() is the acting user; and
--   * the cron path   -- run_auto_invoicing -> generate_term_invoices_core ->
--     generate_invoices_core, invoked by /api/cron/invoices under
--     maintenance_service with NO request identity.
--
-- invoices.created_by is nullable and defaults to auth.uid(). The human path
-- therefore worked, but the cron path silently wrote NULL: measured on a real
-- fixture, the cron created INV-2026-000001 with created_by IS NULL, while the
-- same school billed through generate_invoices as an authenticated owner
-- recorded that owner. Nothing failed -- the invoice simply had no author, so
-- "who billed this family?" was unanswerable for every automated invoice.
--
-- Fix: resolve coalesce(auth.uid(), platform_automation_actor()) once and pass
-- it explicitly. The human path is unchanged (it keeps the real user), which is
-- the protected behaviour; the automation path is now attributable.
--
-- Rollback: reverting restores nullable/unattributed rows; no schema objects are
-- added, altered or dropped, and CREATE OR REPLACE preserves the existing
-- EXECUTE grants (postgres only). Verified after applying.
CREATE OR REPLACE FUNCTION public._invoice_engine(p_school uuid, p_fee_structure uuid, p_term uuid, p_student uuid, p_due_on date, p_installments integer, p_interval_days integer, p_billing_on date)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_struct record; v_student record; v_seq bigint; v_invoice uuid; v_count integer := 0;
  v_actor uuid;
  v_lines jsonb; v_total numeric(14, 2); v_scope numeric;
begin
  -- S2-019: this engine is reached from BOTH a human request (generate_invoices,
  -- where auth.uid() is the actor) and the auto-invoicing cron
  -- (run_auto_invoicing -> generate_term_invoices_core), which runs under
  -- maintenance_service with NO identity. invoices.created_by is nullable with a
  -- default of auth.uid(), so the cron path silently wrote NULL -- every
  -- automatically generated invoice was unattributed. Fall back to the documented
  -- automation identity; the human path keeps the real user via auth.uid().
  v_actor := coalesce(auth.uid(), public.platform_automation_actor());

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
      term_id, fee_structure_id, currency, due_on, total_amount, billing_period, created_by)
    values (p_school, 'INV-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 6, '0'),
            v_student.id, v_struct.academic_year_id, p_term, p_fee_structure,
            v_struct.currency, p_due_on, v_total, p_billing_on, v_actor)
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
end $function$
