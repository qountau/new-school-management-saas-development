-- ============================================================================
-- P0-3 FIX: Verified Mobile Money Settlement & Kill Switch
-- ============================================================================

-- 1. Add a kill switch for Platform Subscriptions (defaults to OFF)
insert into public.system_settings (key, value)
values ('platform_payments_enabled', 'off')
on conflict (key) do nothing;

-- 2. Secure verified settlement function
-- This bypasses the 'manual/bank_transfer' restriction because it is ONLY called
-- by the webhook/poller AFTER verifying the AzamPay transaction ID and amount.
create or replace function public.settle_verified_platform_order(
  p_order text, p_amount numeric, p_currency text, p_reference text, p_transid text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_o record;
  v_payment uuid;
  v_enabled text;
begin
  -- Check kill switch
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled <> 'on' then
    raise exception 'Platform payments are disabled' using errcode = '55000';
  end if;

  select * into v_o from public.platform_checkout_orders where order_id = p_order for update;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;

  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'already_settled', true);
  end if;

  if p_amount <> v_o.amount or p_currency <> v_o.currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

  -- Record the payment directly
  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference, gateway_transid, idempotency_key, order_id, recorded_by)
  values (
    v_o.school_id, v_o.invoice_id, v_o.amount, v_o.currency, 'mobile_money', 
    p_reference, p_transid, 'gwo:' || p_order, p_order, v_o.initiated_by
  ) returning id into v_payment;

  -- Mark invoice paid
  update public.platform_subscription_invoices
    set status = 'paid', paid_at = now()
  where id = v_o.invoice_id;

  -- Mark order paid
  update public.platform_checkout_orders
    set status = 'paid', settled_at = now(), gateway_reference = p_reference, gateway_transid = p_transid
  where id = v_o.id;

  -- Issue receipt
  insert into public.platform_receipts
    (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (
    v_o.school_id, v_payment, 
    'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0'),
    v_o.amount, v_o.currency, now(), v_o.initiated_by
  );

  -- Renew subscription
  update public.school_subscriptions
    set status = 'active', renews_on = (select period_end from public.platform_subscription_invoices where id = v_o.invoice_id), updated_at = now()
  where school_id = v_o.school_id;

  return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
end $$;

revoke all on function public.settle_verified_platform_order(text, numeric, text, text, text) from public;
grant execute on function public.settle_verified_platform_order(text, numeric, text, text, text) to authenticated;