-- ============================================================================
-- MASTER FIX: Resolves P0 and P1 findings from the Deep Audit
-- ============================================================================

-- P0-3: Grant settlement_service to the migration/connection role, NEVER to
-- authenticated. Using current_user works on hosted Supabase and local PG.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'settlement_service') then
    create role settlement_service nologin noinherit;
  end if;
end $$;
do $$ begin
  execute format('grant settlement_service to %I', current_user);
exception when duplicate_object then null;
end $$;

-- P0-1: Add missing columns to settlement_verifications
alter table public.settlement_verifications 
  add column if not exists consumed_at timestamptz,
  add column if not exists verified_currency char(3);

-- P0-1: Canonical contract used by SQL, TypeScript and tests:
-- (school, order, amount, currency, transaction id, reference, domain).
-- Drop both historical overloads first: CREATE OR REPLACE cannot rename input
-- parameters and was the deterministic cause of the migration failure.
drop function if exists public.issue_settlement_token(uuid, text, numeric, text, text, text);
drop function if exists public.issue_settlement_token(uuid, text, numeric, text, text, text, text);
create or replace function public.issue_settlement_token(
  p_school uuid, p_order text, p_amount numeric,
  p_currency text, p_transid text, p_reference text, p_domain text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_token text;
begin
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

  insert into public.settlement_verifications
    (token, school_id, order_id, verified_amount, verified_transid, verified_reference, verified_currency, domain)
  values (v_token, p_school, p_order, p_amount, p_transid, p_reference, p_currency, p_domain);

  return v_token;
end $$;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text) from public;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text) from anon;
revoke all on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text) from authenticated;
grant execute on function public.issue_settlement_token(uuid, text, numeric, text, text, text, text) to settlement_service;


-- P0-1: Update settle_verified_platform_order to check currency and consumed_at
create or replace function public.settle_verified_platform_order(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_tok record;
  v_o record;
  v_payment uuid;
  v_enabled text;
  v_receipt_num text;
begin
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled <> 'on' then raise exception 'Platform payments are disabled' using errcode = '55000'; end if;

  update public.settlement_verifications
  set consumed = true, consumed_at = now()
  where token = p_token and domain = 'platform_subscription' and consumed = false and expires_at > now()
  returning * into v_tok;

  if not found then raise exception 'Invalid or expired token' using errcode = '22023'; end if;

  select * into v_o from public.platform_checkout_orders where order_id = v_tok.order_id for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if v_o.status = 'paid' then return jsonb_build_object('status', 'paid', 'already_settled', true); end if;

  if v_tok.verified_amount <> v_o.amount or v_tok.verified_currency <> v_o.currency then
    raise exception 'Amount or currency mismatch' using errcode = '22023';
  end if;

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

  update public.school_subscriptions 
  set status = 'active', renews_on = (select period_end from public.platform_subscription_invoices where id = v_o.invoice_id), changed_at = now(), changed_by = v_o.initiated_by 
  where school_id = v_o.school_id;

  return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
end $$;
revoke all on function public.settle_verified_platform_order(text) from public;
revoke all on function public.settle_verified_platform_order(text) from anon;
grant execute on function public.settle_verified_platform_order(text) to authenticated;


-- P1-3: Fix create_platform_checkout to validate provider again
create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns table (order_id text, public_token text, reused boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_inv record; v_new_order text; v_new_token text; v_id uuid; v_existing record; v_lock_key bigint; v_enabled text;
begin
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled <> 'on' then raise exception 'Platform payments are disabled' using errcode = '55000'; end if;

  if not public.is_platform_admin() and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  -- Validate provider
  if p_mno_provider not in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa') then
    raise exception 'Invalid MNO provider' using errcode = '22023';
  end if;

  select * into v_inv from public.platform_subscription_invoices where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;

  v_lock_key := ('x' || substr(replace(p_invoice::text, '-', ''), 1, 15))::bit(60)::bigint;
  perform pg_advisory_xact_lock(v_lock_key);

  select pco.id, pco.order_id, pco.public_token into v_existing
    from public.platform_checkout_orders pco
    where pco.invoice_id = p_invoice and pco.status in ('pending', 'processing')
    order by pco.initiated_at desc limit 1;

  if found then
    order_id := v_existing.order_id; public_token := v_existing.public_token; reused := true; return next; return;
  end if;

  v_new_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_new_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by)
  values (p_school, p_invoice, v_new_order, v_new_token, v_inv.total_amount, v_inv.currency, p_mno_provider, auth.uid())
  returning id into v_id;

  order_id := v_new_order; public_token := v_new_token; reused := false; return next;
end $$;

-- P1-4: Fix record_platform_payment idempotency and status check
create or replace function public.record_platform_payment(
  p_school uuid, p_invoice uuid, p_amount numeric, p_method text,
  p_reference text, p_idempotency_key text, p_payer_name text default null,
  p_order_id text default null, p_provider_ref text default null, p_transid text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv record; v_payment uuid; v_receipt uuid; v_caller uuid; v_existing record; v_receipt_num text; v_order_check record;
begin
  v_caller := auth.uid();
  if v_caller is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if not public.is_platform_admin() and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_method not in ('bank_transfer', 'manual') then
    raise exception 'Method not allowed' using errcode = '22023';
  end if;

  -- Idempotency FIX
  select id, school_id, invoice_id into v_existing from public.platform_subscription_payments where idempotency_key = p_idempotency_key;
  if found then 
    if v_existing.school_id <> p_school or v_existing.invoice_id <> p_invoice then
      raise exception 'Idempotency key collision across schools/invoices' using errcode = '22023';
    end if;
    return v_existing.id; 
  end if;

  -- Order validation FIX
  if p_order_id is not null then
    select * into v_order_check from public.platform_checkout_orders 
    where order_id = p_order_id and school_id = p_school and invoice_id = p_invoice;
    if not found then raise exception 'Order does not match school and invoice' using errcode = '42501'; end if;
    if v_order_check.status not in ('pending', 'processing') then
      raise exception 'Order is already in a terminal state' using errcode = '22023';
    end if;
  end if;

  select * into v_inv from public.platform_subscription_invoices where id = p_invoice and school_id = p_school and status = 'issued';
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if p_amount <> v_inv.total_amount then raise exception 'Amount mismatch' using errcode = '22023'; end if;

  insert into public.platform_subscription_payments
    (school_id, invoice_id, amount, currency, method, provider_reference, gateway_transid, payer_name, idempotency_key, order_id, recorded_by)
  values (p_school, p_invoice, p_amount, v_inv.currency, p_method, p_provider_ref, p_transid, p_payer_name, p_idempotency_key, p_order_id, v_caller)
  returning id into v_payment;

  update public.platform_subscription_invoices set status = 'paid', paid_at = now() where id = p_invoice;

  if p_order_id is not null then
    update public.platform_checkout_orders set status = 'paid', settled_at = now() where order_id = p_order_id and status IN ('pending', 'processing');
  end if;

  v_receipt_num := 'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0');
  insert into public.platform_receipts (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment, v_receipt_num, p_amount, v_inv.currency, now(), v_caller) returning id into v_receipt;

  update public.school_subscriptions set status = 'active', renews_on = v_inv.period_end, changed_at = now(), changed_by = v_caller where school_id = p_school;
  return v_payment;
end $$;

-- P1-11: Fix sibling count overcounting
create or replace function public.sibling_rank(p_school uuid, p_student uuid)
returns int language sql stable set search_path = '' as $$
  select count(distinct sg2.student_id)::int + 1
  from public.student_guardians sg1
  join public.student_guardians sg2 on sg2.school_id = sg1.school_id and sg2.guardian_id = sg1.guardian_id
  join public.students s2 on s2.school_id = sg2.school_id and s2.id = sg2.student_id and s2.status = 'active'
  join public.student_enrollments e2 on e2.school_id = s2.school_id and e2.student_id = s2.id and e2.status = 'enrolled'
  where sg1.school_id = p_school and sg1.student_id = p_student
    and (e2.created_at < (select min(e3.created_at) from public.student_enrollments e3 where e3.school_id = p_school and e3.student_id = p_student and e3.status = 'enrolled')
    or (e2.created_at = (select min(e3.created_at) from public.student_enrollments e3 where e3.school_id = p_school and e3.student_id = p_student and e3.status = 'enrolled') and s2.id < p_student))
$$;

-- P1-10: Fix late fee intervals
create or replace function public.apply_late_fees(p_school uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_rule record; v_inv record; v_existing numeric(14, 2); v_penalty numeric(14, 2); v_count int := 0; v_period text;
begin
  if not public.has_permission(p_school, 'finance.manage_fees') then raise exception 'Permission denied' using errcode = '42501'; end if;

  for v_rule in select * from public.late_fee_rules where school_id = p_school and is_active and (academic_year_id is null or academic_year_id in (select id from public.academic_years where school_id = p_school and is_current)) loop
    for v_inv in select b.invoice_id, b.balance, b.due_on from public.invoice_balances b where b.school_id = p_school and b.status = 'issued' and b.balance > v_rule.min_overdue_balance and b.due_on is not null and b.due_on + v_rule.grace_days < current_date loop
      
      v_period := case when v_rule.frequency = 'monthly' then to_char(current_date, 'YYYY-MM') when v_rule.frequency = 'weekly' then to_char(current_date, 'IYYY-IW') else 'one_time' end;

      select coalesce(sum(a.amount), 0) into v_existing from public.financial_adjustments a
      where a.school_id = p_school and a.invoice_id = v_inv.invoice_id and a.kind = 'penalty' and a.reason like 'Late fee: ' || v_rule.name || '%';

      if v_rule.penalty_type = 'fixed' then v_penalty := v_rule.penalty_value; else v_penalty := round(v_inv.balance * v_rule.penalty_value / 100, 2); end if;
      if v_rule.max_penalty is not null then v_penalty := least(v_penalty, v_rule.max_penalty - v_existing); end if;

      continue when v_penalty <= 0;
      continue when exists (select 1 from public.financial_adjustments where school_id = p_school and invoice_id = v_inv.invoice_id and kind = 'penalty' and reason like 'Late fee: ' || v_rule.name || '%' || v_period || '%');

      insert into public.financial_adjustments (school_id, invoice_id, kind, direction, amount, reason, created_by)
      values (p_school, v_inv.invoice_id, 'penalty', 'increase', v_penalty, 'Late fee: ' || v_rule.name || ' (' || v_period || ')', auth.uid());
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end $$;