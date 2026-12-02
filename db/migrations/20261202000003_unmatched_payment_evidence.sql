-- Financial evidence is explicit. Existing amount/currency remain the expected
-- order values for compatibility; provider evidence is separate and nullable.
alter table public.unmatched_payments
  add column if not exists expected_amount numeric(14,2),
  add column if not exists expected_currency char(3),
  add column if not exists provider_amount numeric(14,2),
  add column if not exists provider_currency char(3);
update public.unmatched_payments set
  expected_amount=coalesce(expected_amount,amount),
  expected_currency=coalesce(expected_currency,currency),
  provider_amount=coalesce(provider_amount,amount),
  provider_currency=coalesce(provider_currency,currency)
where expected_amount is null or expected_currency is null;
alter table public.unmatched_payments
  add constraint unmatched_expected_amount_chk check(expected_amount is null or expected_amount > 0),
  add constraint unmatched_expected_currency_chk check(expected_currency is null or expected_currency ~ '^[A-Z]{3}$'),
  add constraint unmatched_provider_amount_chk check(provider_amount is null or provider_amount > 0),
  add constraint unmatched_provider_currency_chk check(provider_currency is null or provider_currency ~ '^[A-Z]{3}$');

create or replace function public.record_unmatched_payment_evidence(
  p_domain text,p_school uuid,p_order text,p_invoice uuid,
  p_expected_amount numeric,p_expected_currency text,
  p_provider_amount numeric,p_provider_currency text,
  p_transid text,p_reference text,p_reason text,p_order_status text
) returns uuid language plpgsql security definer set search_path='' as $$
declare v_id uuid;
begin
  if p_expected_amount is null or p_expected_amount <= 0 or p_expected_currency !~ '^[A-Z]{3}$' then
    raise exception 'Expected order evidence is invalid' using errcode='22023';
  end if;
  if p_provider_amount is not null and p_provider_amount <= 0 then raise exception 'Provider amount is invalid' using errcode='22023'; end if;
  if p_provider_currency is not null and p_provider_currency !~ '^[A-Z]{3}$' then raise exception 'Provider currency is invalid' using errcode='22023'; end if;
  insert into public.unmatched_payments(domain,school_id,order_id,invoice_id,amount,currency,
    expected_amount,expected_currency,provider_amount,provider_currency,gateway_transid,gateway_reference,reason,order_status_at_receipt)
  values(p_domain,p_school,p_order,p_invoice,p_expected_amount,p_expected_currency,
    p_expected_amount,p_expected_currency,p_provider_amount,p_provider_currency,p_transid,p_reference,p_reason,p_order_status)
  on conflict(domain,order_id) do update set
    seen_count=public.unmatched_payments.seen_count+1,last_seen_at=now(),
    provider_amount=coalesce(excluded.provider_amount,public.unmatched_payments.provider_amount),
    provider_currency=coalesce(excluded.provider_currency,public.unmatched_payments.provider_currency)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.record_unmatched_payment_evidence(text,uuid,text,uuid,numeric,text,numeric,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_unmatched_payment_evidence(text,uuid,text,uuid,numeric,text,numeric,text,text,text,text,text) to settlement_service;
