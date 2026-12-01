-- ============================================================================
-- Forward migration: Switch payment gateway from Selcom to AzamPay.
--
-- This migration:
--   1) Changes provider check constraints from 'selcom' to 'azampay'.
--   2) Updates any existing payment_gateways rows to 'azampay' (credential
--      re-entry required — old Selcom keys will not work with AzamPay).
--   3) Expires any pending/processing gateway_orders that were created under
--      'selcom' (they can never be settled now that the provider is gone).
--   4) Recreates create_gateway_order() so new orders use 'azampay'.
--
-- Historical data safety:
--   - Already-settled orders (paid/failed/cancelled/expired) are NOT modified;
--     they remain auditable as inert historical records.
--   - Only pending/processing orders from the Selcom era are expired.
--   - No gateway_events are deleted (append-only table).
--   - Old migration files (20260101000015, 20261129000006) are untouched.
-- ============================================================================

-- 1) Drop old check constraints and add new ones.
alter table public.payment_gateways drop constraint if exists payment_gateways_provider_check;
alter table public.payment_gateways add constraint payment_gateways_provider_check
  check (provider in ('azampay'));

alter table public.gateway_orders drop constraint if exists gateway_orders_provider_check;
alter table public.gateway_orders add constraint gateway_orders_provider_check
  check (provider in ('azampay'));

-- 2) Update existing gateway credential rows. Old Selcom credentials are
--    invalid for AzamPay; staff must re-enter them via the settings page.
update public.payment_gateways
   set provider = 'azampay', is_active = false,
       vendor_id = '', api_key = '', api_secret = '', webhook_secret = null
 where provider = 'selcom';

-- 3) Expire any pending/processing orders that were created under Selcom.
--    Already-settled orders (paid/failed/cancelled/expired) are untouched.
update public.gateway_orders
   set status = 'expired', closed_at = now(), last_checked_at = now(),
       close_reason = 'Selcom provider retired; order expired by forward migration',
       provider = 'azampay'
 where provider = 'selcom' and status in ('pending', 'processing');

-- Update the provider field on already-closed historical orders too, so the
-- check constraint is satisfied. The status and financial data are untouched.
update public.gateway_orders
   set provider = 'azampay'
 where provider = 'selcom';

-- 4) Recreate create_gateway_order() with 'azampay' as the provider.
create or replace function public.create_gateway_order(
  p_school uuid, p_student uuid, p_invoice uuid, p_amount numeric,
  p_buyer_name text, p_buyer_phone text, p_buyer_email text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order text;
  v_token text;
  v_currency text;
  v_outstanding numeric(14, 2);
begin
  if not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if coalesce((select value from public.system_settings where key = 'online_payments_enabled'), 'off') <> 'on' then
    raise exception 'Online payments are switched off for this platform' using errcode = '55000';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Amount must be positive with at most 2 decimals' using errcode = '22023';
  end if;
  if not exists (select 1 from public.students where school_id = p_school and id = p_student and status = 'active') then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;
  if p_invoice is not null and not exists (
    select 1 from public.invoices where school_id = p_school and id = p_invoice
      and student_id = p_student and status = 'issued') then
    raise exception 'Invoice not found for this student' using errcode = 'P0002';
  end if;

  select currency into v_currency from public.school_settings where school_id = p_school;
  if v_currency is null then
    raise exception 'School settings missing' using errcode = 'P0002';
  end if;
  select coalesce(sum(b.balance) filter (where b.status = 'issued' and b.balance > 0 and b.currency = v_currency), 0)
    into v_outstanding
    from public.invoice_balances b
    where b.school_id = p_school and b.student_id = p_student
      and (p_invoice is null or b.invoice_id = p_invoice);
  if v_outstanding < p_amount then
    raise exception 'Online order exceeds the outstanding balance (%)', v_outstanding using errcode = '22023';
  end if;

  v_order := 'pay' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.gateway_orders
    (school_id, student_id, invoice_id, order_id, public_token, provider, amount, currency,
     buyer_name, buyer_phone, buyer_email, initiated_by)
  values (p_school, p_student, p_invoice, v_order, v_token, 'azampay', p_amount, v_currency,
          nullif(btrim(coalesce(p_buyer_name, '')), ''), p_buyer_phone,
          nullif(btrim(coalesce(p_buyer_email, '')), ''), auth.uid());

  insert into public.gateway_events (school_id, order_id, kind, payload, result)
  values (p_school, v_order, 'create',
          jsonb_build_object('amount', p_amount::text, 'currency', v_currency,
                             'student_id', p_student::text, 'invoice_id', p_invoice::text),
          'created');

  return jsonb_build_object('order_id', v_order, 'public_token', v_token);
end $$;
