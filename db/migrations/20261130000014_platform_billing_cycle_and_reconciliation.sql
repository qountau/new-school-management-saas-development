-- ============================================================================
-- 000014  SaaS billing correctness + server-side reconciliation queue
--
--  P1-6  billing_cycle is PERSISTED on school_subscriptions and used by
--        run_subscription_renewals (no more monthly default).
--  P1-7  Platform invoice numbers come from a SEQUENCE (no max()+1 race).
--  P1-5  platform_checkout_orders gets a retry/backoff/lease schema and a
--        fair, SKIP LOCKED claim function used by the cron worker.  The
--        browser is never required to complete reconciliation.
--  P1    create_platform_checkout validates the provider, and seeds the queue.
--  P1    record_platform_payment (manual/bank) renews from period_end + 1 day
--        and persists the cycle; settlement (000012) does the same.
-- ============================================================================

-- A0. Reconciliation queue column (normally added by 000012).  Declared here as
--     well so this migration is self-sufficient on an installation whose
--     20261130000012 history entry was written by the superseded audit file.
alter table public.platform_checkout_orders
  add column if not exists next_check_at timestamptz;

-- A. Persisted billing cycle ----------------------------------------------------
alter table public.school_subscriptions
  add column if not exists billing_cycle text not null default 'monthly'
    check (billing_cycle in ('monthly', 'quarterly', 'annual'));

update public.school_subscriptions ss
   set billing_cycle = x.billing_cycle
  from (select distinct on (school_id) school_id, billing_cycle
          from public.platform_subscription_invoices
         where status <> 'void'
         order by school_id, period_start desc, invoice_number desc) x
 where x.school_id = ss.school_id;

create or replace function public.platform_period_end(p_start date, p_cycle text)
returns date language sql immutable set search_path = '' as $$
  select (p_start + case p_cycle
            when 'monthly' then interval '1 month'
            when 'quarterly' then interval '3 months'
            when 'annual' then interval '1 year'
            else null end)::date - 1
$$;

-- renews_on is the first day of the NEXT period, so paying one period must give
-- period_end + 1.  Repair rows written by the older (period_end) versions.
update public.school_subscriptions ss
   set renews_on = i.period_end + 1
  from (select distinct on (school_id) school_id, period_end
          from public.platform_subscription_invoices
         where status = 'paid' order by school_id, period_end desc) i
 where i.school_id = ss.school_id and ss.renews_on = i.period_end;

-- B. Invoice numbers from a sequence ---------------------------------------------
do $$
declare v_max bigint;
begin
  if not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relname = 'platform_invoice_seq') then
    create sequence public.platform_invoice_seq start 1;
  end if;
  select coalesce(max(substring(invoice_number from '^PSI-([0-9]+)$')::bigint), 0) into v_max
    from public.platform_subscription_invoices;
  perform setval('public.platform_invoice_seq', greatest(v_max, 1), v_max > 0);
end $$;

create or replace function public.create_platform_invoice(
  p_school uuid, p_plan_key text, p_cycle text, p_period_start date, p_period_end date,
  p_is_renewal boolean default false, p_is_proration boolean default false,
  p_previous_invoice uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.subscription_plans; v_price numeric(14, 2); v_invoice uuid;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  select * into v_plan from public.subscription_plans where key = p_plan_key and is_active;
  if not found then raise exception 'Unknown or inactive plan' using errcode = 'P0002'; end if;
  v_price := case p_cycle when 'monthly' then v_plan.price_monthly
                          when 'quarterly' then v_plan.price_quarterly
                          when 'annual' then v_plan.price_annual else null end;
  if v_price is null then raise exception 'Invalid billing cycle' using errcode = '22023'; end if;
  if v_price <= 0 then raise exception 'Plan has no price for the % cycle', p_cycle using errcode = '22023'; end if;

  -- ATOMIC counter: concurrent transactions each receive a distinct number.
  insert into public.platform_subscription_invoices
    (school_id, invoice_number, plan_key, billing_cycle, plan_name, unit_price,
     subtotal, total_amount, period_start, period_end, due_on,
     is_renewal, is_proration, previous_invoice_id)
  values (p_school, 'PSI-' || lpad(nextval('public.platform_invoice_seq'::regclass)::text, 6, '0'),
          p_plan_key, p_cycle, v_plan.name, v_price, v_price, v_price,
          p_period_start, p_period_end, p_period_start,
          p_is_renewal, p_is_proration, p_previous_invoice)
  returning id into v_invoice;
  return v_invoice;
end $$;

-- C. Renewal uses the school's persisted cycle ------------------------------------
create or replace function public.run_subscription_renewals()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sub record; v_count int := 0; v_failed int := 0;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  for v_sub in
    select ss.school_id, ss.plan_key, ss.renews_on, ss.billing_cycle
    from public.school_subscriptions ss
    join public.schools sc on sc.id = ss.school_id and sc.status = 'active'
    where ss.status in ('active', 'past_due')
      and ss.plan_key <> 'trial'
      and ss.renews_on is not null
      and ss.renews_on <= current_date + 7
      and not exists (
        select 1 from public.platform_subscription_invoices psi
        where psi.school_id = ss.school_id and psi.plan_key = ss.plan_key
          and psi.status in ('issued', 'paid') and psi.period_start >= ss.renews_on)
    order by ss.renews_on, ss.school_id
  loop
    begin
      perform public.create_platform_invoice(
        v_sub.school_id, v_sub.plan_key, v_sub.billing_cycle,
        v_sub.renews_on, public.platform_period_end(v_sub.renews_on, v_sub.billing_cycle),
        true, false, null);
      v_count := v_count + 1;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'renewal failed for school %: %', v_sub.school_id, sqlerrm;
    end;
  end loop;
  return jsonb_build_object('renewals_created', v_count, 'failed', v_failed, 'ran_at', now());
end $$;

create or replace function public.platform_change_plan(
  p_school uuid, p_new_plan text, p_cycle text, p_reason text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old_plan text; v_old_sub record; v_invoice uuid; v_end date;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  if p_cycle not in ('monthly', 'quarterly', 'annual') then
    raise exception 'Invalid billing cycle' using errcode = '22023';
  end if;
  if not exists (select 1 from public.subscription_plans where key = p_new_plan and is_active) then
    raise exception 'Unknown plan' using errcode = 'P0002';
  end if;

  select * into v_old_sub from public.school_subscriptions where school_id = p_school;
  v_old_plan := coalesce(v_old_sub.plan_key, 'trial');

  update public.platform_subscription_invoices
     set status = 'void',
         void_reason = 'Plan changed from ' || v_old_plan || ' to ' || p_new_plan || ': ' || p_reason
   where school_id = p_school and status = 'issued';

  v_end := public.platform_period_end(current_date, p_cycle);
  v_invoice := public.create_platform_invoice(p_school, p_new_plan, p_cycle, current_date, v_end,
                                              false, v_old_plan <> p_new_plan, null);

  insert into public.school_subscriptions (school_id, plan_key, status, renews_on, billing_cycle, changed_by)
  values (p_school, p_new_plan, 'active', v_end + 1, p_cycle, auth.uid())
  on conflict (school_id) do update
    set plan_key = excluded.plan_key, status = 'active', renews_on = excluded.renews_on,
        billing_cycle = excluded.billing_cycle, changed_by = excluded.changed_by, changed_at = now();

  perform public.write_audit(p_school, 'platform.plan_changed', 'school_subscriptions', p_school::text,
    jsonb_build_object('from', v_old_plan, 'to', p_new_plan, 'cycle', p_cycle, 'reason', p_reason));
  return jsonb_build_object('invoice_id', v_invoice, 'old_plan', v_old_plan, 'new_plan', p_new_plan,
                            'billing_cycle', p_cycle);
end $$;

-- Settlement (000012) and manual payments persist the paid invoice's cycle.
create or replace function public._platform_apply_payment(
  p_school uuid, p_invoice uuid, p_order text, p_amount numeric, p_currency text,
  p_reference text, p_transid text, p_actor uuid, p_idempotency text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.platform_subscription_invoices%rowtype; v_payment uuid;
begin
  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school for update;
  if not found or v_inv.status <> 'issued' then
    raise exception 'Platform invoice is not open' using errcode = 'P0001';
  end if;
  if v_inv.total_amount <> p_amount or v_inv.currency <> p_currency then
    raise exception 'Amount or currency does not match the invoice' using errcode = '22023';
  end if;
  insert into public.platform_subscription_payments
    (school_id, invoice_id, order_id, amount, currency, method, provider_reference,
     gateway_transid, idempotency_key, recorded_by)
  values (p_school, p_invoice, p_order, p_amount, p_currency, 'mobile_money',
          p_reference, p_transid, p_idempotency, p_actor)
  returning id into v_payment;
  insert into public.platform_receipts (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment,
          'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0'),
          p_amount, p_currency, now(), p_actor);
  update public.platform_subscription_invoices set status = 'paid', paid_at = now() where id = p_invoice;
  update public.school_subscriptions
     set status = 'active', renews_on = v_inv.period_end + 1,
         billing_cycle = v_inv.billing_cycle, changed_at = now(), changed_by = p_actor
   where school_id = p_school;
  return v_payment;
end $$;
revoke all on function public._platform_apply_payment(uuid, uuid, text, numeric, text, text, text, uuid, text)
  from public, anon, authenticated;

create or replace function public.record_platform_payment(
  p_school uuid, p_invoice uuid, p_amount numeric, p_method text,
  p_reference text, p_idempotency_key text, p_payer_name text default null,
  p_order_id text default null, p_provider_ref text default null, p_transid text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.platform_subscription_invoices%rowtype; v_payment uuid; v_caller uuid; v_existing uuid;
  v_order public.platform_checkout_orders%rowtype;
begin
  v_caller := auth.uid();
  if v_caller is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if not public.is_platform_admin() then
    raise exception 'Only a platform administrator can record manual platform payments' using errcode = '42501';
  end if;
  if p_method not in ('bank_transfer', 'manual') then
    raise exception 'Method not allowed. Mobile money settles through the verified path.' using errcode = '22023';
  end if;
  if p_order_id is not null then
    -- A manual record may only reference an order that is for THIS school+invoice
    -- and still open; it must not point at a paid order or one that settles later.
    select * into v_order from public.platform_checkout_orders
      where order_id = p_order_id and school_id = p_school and invoice_id = p_invoice for update;
    if not found then raise exception 'Order does not match school and invoice' using errcode = '42501'; end if;
    if v_order.status not in ('pending', 'processing', 'expired', 'cancelled', 'failed') then
      raise exception 'Order is already settled' using errcode = '55000';
    end if;
  end if;
  select id into v_existing from public.platform_subscription_payments where idempotency_key = p_idempotency_key;
  if found then return v_existing; end if;

  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' for update;
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if p_amount <> v_inv.total_amount then raise exception 'Amount mismatch' using errcode = '22023'; end if;

  insert into public.platform_subscription_payments
    (school_id, invoice_id, order_id, amount, currency, method, provider_reference,
     gateway_transid, payer_name, idempotency_key, recorded_by)
  values (p_school, p_invoice, null, p_amount, v_inv.currency, p_method, coalesce(p_provider_ref, p_reference),
          p_transid, p_payer_name, p_idempotency_key, v_caller)
  returning id into v_payment;
  insert into public.platform_receipts (school_id, payment_id, receipt_number, amount, currency, issued_at, issued_by)
  values (p_school, v_payment,
          'PRCT-' || lpad(nextval('public.platform_receipt_seq'::regclass)::text, 6, '0'),
          p_amount, v_inv.currency, now(), v_caller);
  update public.platform_subscription_invoices set status = 'paid', paid_at = now() where id = p_invoice;
  -- a still-open checkout for this invoice is now moot: close it so it cannot double-charge
  update public.platform_checkout_orders
     set status = 'cancelled', closed_at = now(), close_reason = 'invoice-paid-manually', next_check_at = null
   where invoice_id = p_invoice and status in ('pending', 'processing');
  update public.school_subscriptions
     set status = 'active', renews_on = v_inv.period_end + 1, billing_cycle = v_inv.billing_cycle,
         changed_at = now(), changed_by = v_caller
   where school_id = p_school;
  return v_payment;
end $$;
revoke all on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text)
  from public, anon;
grant execute on function public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text)
  to authenticated;

-- D. Reconciliation queue ---------------------------------------------------------
alter table public.platform_checkout_orders
  add column if not exists check_attempts int not null default 0,
  add column if not exists last_check_error text,
  add column if not exists last_provider_status text,
  add column if not exists window_ends_at timestamptz;

update public.platform_checkout_orders
   set window_ends_at = initiated_at + interval '30 minutes'
 where window_ends_at is null;
update public.platform_checkout_orders
   set next_check_at = now()
 where status in ('pending', 'processing') and next_check_at is null;

create index if not exists platform_checkout_reconcile_idx
  on public.platform_checkout_orders (next_check_at)
  where next_check_at is not null;

-- Backoff schedule (attempts counts server-side provider checks):
--   0-2: 30s   3-5: 1m   6-9: 2m   10-14: 5m   15+: 15m ;  expired tail: 30m
create or replace function public.platform_next_check_delay(p_attempts int, p_status text)
returns interval language sql immutable set search_path = '' as $$
  select case
    when p_status = 'expired' then interval '30 minutes'
    when p_attempts < 3  then interval '30 seconds'
    when p_attempts < 6  then interval '1 minute'
    when p_attempts < 10 then interval '2 minutes'
    when p_attempts < 15 then interval '5 minutes'
    else interval '15 minutes' end
$$;

-- Orders stay reconcilable for 24h after the payment window closes: a late
-- success then lands in unmatched_payments (policy: 000012), never vanishes.
create or replace function public.claim_platform_orders_for_reconciliation(
  p_limit int default 25, p_per_school int default 3, p_lease interval default interval '90 seconds'
) returns table (
  order_id text, school_id uuid, invoice_id uuid, amount numeric, currency text,
  mno_provider text, gateway_transid text, status text, check_attempts int, window_ends_at timestamptz)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  return query
  with eligible as (
    select o.id, o.school_id, o.next_check_at,
           row_number() over (partition by o.school_id order by o.next_check_at, o.id) as rn
    from public.platform_checkout_orders o
    where o.next_check_at is not null and o.next_check_at <= now()
      and (o.status in ('pending', 'processing', 'failed', 'cancelled')
           or (o.status = 'expired' and o.closed_at > now() - interval '24 hours'))
  ),
  picked as (            -- fair: round-robin across schools, oldest due first
    select e.id from eligible e where e.rn <= p_per_school
    order by e.rn, e.next_check_at, e.id limit least(greatest(p_limit, 1), 200)
  ),
  locked as (
    select o.id from public.platform_checkout_orders o
    where o.id in (select id from picked)
      and o.next_check_at is not null and o.next_check_at <= now()
    for update skip locked
  )
  update public.platform_checkout_orders u
     set next_check_at = now() + p_lease,           -- lease: crashed worker => retried later
         check_attempts = u.check_attempts + 1,
         last_checked_at = now()
   from locked
   where u.id = locked.id
  returning u.order_id, u.school_id, u.invoice_id, u.amount, u.currency::text,
            u.mno_provider, u.gateway_transid, u.status, u.check_attempts, u.window_ends_at;
end $$;
revoke all on function public.claim_platform_orders_for_reconciliation(int, int, interval) from public, anon, authenticated;
grant execute on function public.claim_platform_orders_for_reconciliation(int, int, interval) to settlement_service;

-- Record the outcome of ONE provider check and schedule the next one.
--   p_outcome: 'paid' | 'failed' | 'pending' | 'error'
create or replace function public.record_platform_reconcile_result(
  p_order text, p_outcome text, p_provider_status text, p_error text default null
) returns text language plpgsql security definer set search_path = '' as $$
declare v_o public.platform_checkout_orders%rowtype; v_status text;
begin
  if p_outcome not in ('paid', 'failed', 'pending', 'error', 'done') then
    raise exception 'Invalid reconcile outcome' using errcode = '22023';
  end if;
  select * into v_o from public.platform_checkout_orders where order_id = p_order for update;
  if not found then return 'missing'; end if;
  v_status := v_o.status;

  -- 'done': the money was handled elsewhere (settled, or queued in unmatched_payments).
  -- Stop polling; an order that is still open is closed so it cannot be paid twice.
  if p_outcome = 'done' then
    if v_o.status in ('pending', 'processing') then
      update public.platform_checkout_orders
         set status = 'failed', closed_at = now(), close_reason = left(coalesce(p_error, 'payment-needs-review'), 300),
             last_provider_status = p_provider_status, next_check_at = null
       where id = v_o.id;
      return 'failed';
    end if;
    update public.platform_checkout_orders
       set last_provider_status = coalesce(p_provider_status, last_provider_status), next_check_at = null
     where id = v_o.id;
    return v_status;
  end if;

  if v_o.status in ('pending', 'processing') then
    if p_outcome = 'failed' then
      update public.platform_checkout_orders
         set status = 'failed', closed_at = now(), close_reason = left(coalesce(p_provider_status, 'gateway-failed'), 300),
             last_provider_status = p_provider_status, last_check_error = null,
             next_check_at = now() + interval '30 minutes'     -- tail: a "failed" can still turn into a charge
       where id = v_o.id;
      v_status := 'failed';
    elsif v_o.window_ends_at is not null and v_o.window_ends_at < now()
          and (p_outcome = 'pending'
               or (p_outcome = 'error' and v_o.window_ends_at < now() - interval '2 hours')) then
      -- The payment window elapsed and the provider has NOT confirmed payment
      -- (verified just now, or unreachable for 2h): close the order so the payer can
      -- retry; tail checks continue 24h so a late success is routed to staff review.
      update public.platform_checkout_orders
         set status = 'expired',
             closed_at = now(),
             close_reason = case when p_outcome = 'pending' then 'window-elapsed-unpaid-at-provider'
                                 else 'provider-unreachable-after-window' end,
             last_provider_status = coalesce(p_provider_status, last_provider_status),
             last_check_error = left(p_error, 300),
             next_check_at = now() + public.platform_next_check_delay(v_o.check_attempts, 'expired')
       where id = v_o.id;
      v_status := 'expired';
    else
      update public.platform_checkout_orders
         set last_provider_status = coalesce(p_provider_status, last_provider_status),
             last_check_error = left(p_error, 300),
             next_check_at = now() + public.platform_next_check_delay(v_o.check_attempts, v_o.status)
       where id = v_o.id;
    end if;
  elsif v_o.status in ('expired', 'failed', 'cancelled') then
    update public.platform_checkout_orders
       set last_provider_status = coalesce(p_provider_status, last_provider_status),
           last_check_error = left(p_error, 300),
           next_check_at = case when closed_at is null or closed_at > now() - interval '24 hours'
                                then now() + public.platform_next_check_delay(v_o.check_attempts, 'expired')
                                else null end
     where id = v_o.id;
  end if;
  return v_status;
end $$;
revoke all on function public.record_platform_reconcile_result(text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_platform_reconcile_result(text, text, text, text) to settlement_service;

-- Cooldown gate for browser polling: may this order be sent to the provider now?
create or replace function public.platform_poll_allowed(p_order text, p_min_gap interval default interval '8 seconds')
returns boolean language sql security definer set search_path = '' as $$
  with u as (
    update public.platform_checkout_orders
       set last_checked_at = now()
     where order_id = p_order and status in ('pending', 'processing')
       and (last_checked_at is null or last_checked_at < now() - p_min_gap)
    returning 1)
  select exists (select 1 from u)
$$;
revoke all on function public.platform_poll_allowed(text, interval) from public, anon, authenticated;
grant execute on function public.platform_poll_allowed(text, interval) to settlement_service;

-- Operational visibility for the pending-payments panel and the incident runbook.
create or replace view public.platform_pending_payments with (security_invoker = true) as
select o.school_id, o.order_id, o.status, o.amount, o.currency, o.mno_provider,
       o.initiated_at, o.last_checked_at, o.next_check_at, o.check_attempts,
       o.last_provider_status, o.window_ends_at,
       (o.status in ('pending', 'processing')) as awaiting_confirmation
from public.platform_checkout_orders o
where o.status in ('pending', 'processing')
   or (o.status in ('expired', 'failed') and o.closed_at > now() - interval '24 hours');
grant select on public.platform_pending_payments to authenticated;

-- E. create_platform_checkout: validated provider, queue seeded ----------------------
create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns table (order_id text, public_token text, reused boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_inv record; v_new_order text; v_new_token text; v_existing record; v_enabled text;
begin
  select value into v_enabled from public.system_settings where key = 'platform_payments_enabled';
  if v_enabled is distinct from 'on' then
    raise exception 'Platform payments are disabled' using errcode = '55000';
  end if;
  if not public.is_platform_admin()
     and not (public.is_school_member(p_school) and public.has_permission(p_school, 'settings.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_mno_provider is null or p_mno_provider not in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa') then
    raise exception 'Invalid MNO provider' using errcode = '22023';
  end if;
  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;

  perform pg_advisory_xact_lock(hashtextextended('platform-checkout:' || p_invoice::text, 0));
  select pco.order_id, pco.public_token into v_existing
    from public.platform_checkout_orders pco
    where pco.invoice_id = p_invoice and pco.status in ('pending', 'processing')
    order by pco.initiated_at desc limit 1;
  if found then
    order_id := v_existing.order_id; public_token := v_existing.public_token; reused := true;
    return next; return;
  end if;

  v_new_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_new_token := replace(gen_random_uuid()::text, '-', '');
  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by,
     window_ends_at, next_check_at)
  values (p_school, p_invoice, v_new_order, v_new_token, v_inv.total_amount, v_inv.currency, p_mno_provider,
          auth.uid(), now() + interval '30 minutes', now() + interval '45 seconds');
  order_id := v_new_order; public_token := v_new_token; reused := false;
  return next;
end $$;
revoke all on function public.create_platform_checkout(uuid, uuid, text) from public, anon;
grant execute on function public.create_platform_checkout(uuid, uuid, text) to authenticated;

-- F. Kill switch row (defaults OFF; keep it off until the settlement path is verified end to end).
insert into public.system_settings (key, value)
values ('platform_payments_enabled', 'off')
on conflict (key) do nothing;
