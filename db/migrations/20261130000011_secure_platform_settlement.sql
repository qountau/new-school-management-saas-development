-- ============================================================================
-- P0 FIX: Verified Mobile Money Settlement (Bypasses Manual Restriction)
-- ============================================================================

-- Drop the dangerous 5-argument bypass function entirely
drop function if exists public.settle_verified_platform_order(text, numeric, text, text, text);

-- 1. Secure verified settlement function
create or replace function public.settle_verified_platform_order(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_tok record;
  v_o record;
  v_payment uuid;
  v_enabled text;
  v_receipt_num text;
begin
  -- Check kill switch
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled <> 'on' then raise exception 'Platform payments are disabled' using errcode = '55000'; end if;

  -- Consume token atomically
  update public.settlement_verifications
  set consumed = true, consumed_at = now()
  where token = p_token and consumed = false and expires_at > now()
  returning * into v_tok;

  if not found then raise exception 'Invalid or expired token' using errcode = '22023'; end if;

  select * into v_o from public.platform_checkout_orders where order_id = v_tok.order_id for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if v_o.status = 'paid' then return jsonb_build_object('status', 'paid', 'already_settled', true); end if;

  if v_tok.verified_amount <> v_o.amount or v_tok.verified_currency <> v_o.currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

  -- Direct insert (bypasses the manual/bank_transfer restriction of record_platform_payment)
  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference, gateway_transid, idempotency_key, order_id, recorded_by)
  values (
    v_o.school_id, v_o.invoice_id, v_o.amount, v_o.currency, 'mobile_money', v_tok.verified_reference, v_tok.verified_transid, 'gwo:' || v_o.order_id, v_o.order_id, v_o.initiated_by
  ) returning id into v_payment;

  update public.platform_subscription_invoices set status = 'paid', paid_at = now() where id = v_o.invoice_id;
  update public.platform_checkout_orders set status = 'paid', settled_at = now(), gateway_reference = v_tok.verified_reference, gateway_transid = v_tok.verified_transid where id = v_o.id;

  v_receipt_num := 'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0');
  insert into public.platform_receipts (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (v_o.school_id, v_payment, v_receipt_num, v_o.amount, v_o.currency, now(), v_o.initiated_by);

  -- FIX: Use changed_at and changed_by
  update public.school_subscriptions 
  set status = 'active', renews_on = (select period_end from public.platform_subscription_invoices where id = v_o.invoice_id), changed_at = now(), changed_by = v_o.initiated_by 
  where school_id = v_o.school_id;

  return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
end $$;

revoke all on function public.settle_verified_platform_order(text) from public;
grant execute on function public.settle_verified_platform_order(text) to authenticated;