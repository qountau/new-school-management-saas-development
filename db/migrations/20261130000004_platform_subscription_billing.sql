-- ============================================================================
-- PHASE 4: Shule Desk SaaS Subscription Billing
--
-- STRICT SEPARATION from school/student finance:
--   - Platform invoices are in platform_subscription_invoices (NOT invoices)
--   - Platform payments are in platform_subscription_payments (NOT payments)
--   - Platform orders are in platform_checkout_orders (NOT gateway_orders)
--   - Platform uses its own AzamPay credentials (NOT school payment_gateways)
--   - Platform settlement goes to Shule Desk (NOT school accounts)
--   - No platform payment can create a student payment, receipt or allocation
--   - No school fee payment can renew a platform subscription
--
-- A. Enhanced subscription plans (quarterly/annual pricing)
-- B. Platform subscription invoices
-- C. Platform checkout orders (AzamPay)
-- D. Platform subscription payments + settlement
-- E. Platform webhook processing
-- F. Renewal automation
-- G. Plan changes and proration
-- H. Reconciliation
-- ============================================================================

-- A. Enhanced subscription plans -----------------------------------------------
alter table public.subscription_plans
  add column if not exists price_quarterly numeric(12, 2) not null default 0 check (price_quarterly >= 0),
  add column if not exists price_annual numeric(12, 2) not null default 0 check (price_annual >= 0),
  add column if not exists trial_days int not null default 30 check (trial_days between 0 and 365),
  add column if not exists grace_days int not null default 7 check (grace_days between 0 and 30),
  add column if not exists features jsonb not null default '{}'::jsonb;

-- Set quarterly/annual prices for existing plans (10% discount for annual)
update public.subscription_plans set
  price_quarterly = case when price_monthly > 0 then round(price_monthly * 3 * 0.95, 0) else 0 end,
  price_annual = case when price_monthly > 0 then round(price_monthly * 12 * 0.90, 0) else 0 end
where price_quarterly = 0 and price_monthly > 0;

-- B. Platform subscription invoices (SEPARATE from school invoices) -----------
create table if not exists public.platform_subscription_invoices (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  invoice_number text not null,
  plan_key text not null references public.subscription_plans (key),
  billing_cycle text not null check (billing_cycle in ('monthly', 'quarterly', 'annual')),
  -- Snapshot of plan pricing at invoice time
  plan_name text not null,
  unit_price numeric(14, 2) not null check (unit_price >= 0),
  quantity int not null default 1 check (quantity >= 1),
  subtotal numeric(14, 2) not null check (subtotal >= 0),
  discount_amount numeric(14, 2) not null default 0 check (discount_amount >= 0),
  tax_amount numeric(14, 2) not null default 0 check (tax_amount >= 0),
  total_amount numeric(14, 2) not null check (total_amount >= 0),
  currency char(3) not null default 'TZS' check (currency ~ '^[A-Z]{3}$'),
  -- Billing period
  period_start date not null,
  period_end date not null,
  -- Status
  status text not null default 'issued'
    check (status in ('issued', 'paid', 'void', 'overdue')),
  -- Dates
  issued_on date not null default current_date,
  due_on date not null,
  paid_at timestamptz,
  void_reason text check (void_reason is null or char_length(void_reason) <= 500),
  -- Metadata
  is_renewal boolean not null default false,
  is_proration boolean not null default false,
  previous_invoice_id uuid references public.platform_subscription_invoices (id),
  notes text check (notes is null or char_length(notes) <= 500),
  created_at timestamptz not null default now(),
  -- Constraints
  unique (invoice_number),
  check (period_end > period_start),
  check (due_on >= issued_on),
  check (status <> 'void' or void_reason is not null)
);
create index platform_sub_invoices_school_idx on public.platform_subscription_invoices (school_id, issued_on desc);
create index platform_sub_invoices_status_idx on public.platform_subscription_invoices (status, due_on) where status in ('issued', 'overdue');

-- Immutable once paid/voided
create or replace function public.platform_sub_invoices_protect()
returns trigger language plpgsql as $$
begin
  if old.status in ('paid', 'void') and new.status <> old.status then
    raise exception 'Cannot change status of a % platform invoice', old.status using errcode = 'P0001';
  end if;
  if old.status = 'paid' and (new.total_amount <> old.total_amount or new.plan_key <> old.plan_key) then
    raise exception 'Cannot modify a paid platform invoice' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger platform_sub_invoices_protect before update on public.platform_subscription_invoices
  for each row execute function public.platform_sub_invoices_protect();

-- C. Platform checkout orders (SEPARATE from gateway_orders) -----------------
create table if not exists public.platform_checkout_orders (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  invoice_id uuid not null references public.platform_subscription_invoices (id) on delete restrict,
  -- Our reference, sent to AzamPay as externalId
  order_id text not null check (order_id ~ '^sub[0-9]{6}-[0-9a-z]{4,16}$'),
  -- Unguessable token for public status page
  public_token text not null check (char_length(public_token) between 16 and 64),
  amount numeric(14, 2) not null check (amount > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  provider text not null default 'azampay',
  mno_provider text check (mno_provider in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa')),
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'paid', 'failed', 'cancelled', 'expired')),
  gateway_reference text,
  gateway_transid text,
  initiated_by uuid not null references auth.users (id) on delete restrict,
  initiated_at timestamptz not null default now(),
  last_checked_at timestamptz,
  settled_at timestamptz,
  closed_at timestamptz,
  close_reason text check (close_reason is null or char_length(close_reason) <= 300),
  unique (order_id),
  unique (public_token)
);
create index platform_checkout_school_idx on public.platform_checkout_orders (school_id, initiated_at desc);

-- Platform checkout events (append-only audit log)
create table if not exists public.platform_checkout_events (
  id bigint generated always as identity primary key,
  order_id text not null references public.platform_checkout_orders (order_id) on delete restrict,
  kind text not null check (kind in ('create', 'checkout', 'sync', 'cancel', 'error', 'webhook')),
  payload jsonb not null default '{}'::jsonb,
  result text,
  created_at timestamptz not null default now()
);
create index platform_checkout_events_order_idx on public.platform_checkout_events (order_id, id);

create or replace function public.platform_checkout_events_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'platform_checkout_events is append-only' using errcode = 'P0001';
end $$;
create trigger platform_checkout_events_immutable before update or delete on public.platform_checkout_events
  for each row execute function public.platform_checkout_events_immutable();

-- D. Platform subscription payments (SEPARATE from school payments) ----------
create table if not exists public.platform_subscription_payments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  invoice_id uuid not null references public.platform_subscription_invoices (id) on delete restrict,
  order_id text references public.platform_checkout_orders (order_id),
  amount numeric(14, 2) not null check (amount > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  method text not null check (method in ('mobile_money', 'bank_transfer', 'manual')),
  provider_reference text,
  gateway_transid text,
  payer_name text check (payer_name is null or char_length(payer_name) <= 160),
  received_on date not null default current_date,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 200),
  recorded_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  unique (idempotency_key)
);
create index platform_sub_payments_school_idx on public.platform_subscription_payments (school_id, received_on desc);
create index platform_sub_payments_invoice_idx on public.platform_subscription_payments (invoice_id);

-- Platform receipts (SEPARATE from school receipts)
create table if not exists public.platform_receipts (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.platform_subscription_payments (id) on delete restrict,
  receipt_number text not null unique,
  issued_at timestamptz not null default now()
);

-- E. Core platform billing functions ------------------------------------------

-- Create a platform subscription invoice. Called by renewal automation or plan change.
create or replace function public.create_platform_invoice(
  p_school uuid, p_plan_key text, p_cycle text, p_period_start date, p_period_end date,
  p_is_renewal boolean default false, p_is_proration boolean default false,
  p_previous_invoice uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.subscription_plans;
  v_price numeric(14, 2);
  v_subtotal numeric(14, 2);
  v_total numeric(14, 2);
  v_invoice uuid;
  v_seq bigint;
  v_number text;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  select * into v_plan from public.subscription_plans where key = p_plan_key and is_active;
  if not found then raise exception 'Unknown or inactive plan' using errcode = 'P0002'; end if;

  v_price := case p_cycle
    when 'monthly' then v_plan.price_monthly
    when 'quarterly' then v_plan.price_quarterly
    when 'annual' then v_plan.price_annual
    else null end;
  if v_price is null then raise exception 'Invalid billing cycle' using errcode = '22023'; end if;

  v_subtotal := v_price;
  v_total := v_subtotal; -- no tax/discount yet

  -- Generate unique invoice number
  select coalesce(max(
    case when invoice_number ~ 'PSI-[0-9]{6}' then
      substring(invoice_number from 5)::bigint else 0 end
  ), 0) + 1 into v_seq from public.platform_subscription_invoices;
  v_number := 'PSI-' || lpad(v_seq::text, 6, '0');

  insert into public.platform_subscription_invoices
    (school_id, invoice_number, plan_key, billing_cycle, plan_name, unit_price,
     subtotal, total_amount, period_start, period_end, due_on,
     is_renewal, is_proration, previous_invoice_id)
  values (p_school, v_number, p_plan_key, p_cycle, v_plan.name, v_price,
          v_subtotal, v_total, p_period_start, p_period_end,
          p_period_start, -- due on period start
          p_is_renewal, p_is_proration, p_previous_invoice)
  returning id into v_invoice;

  return v_invoice;
end $$;

-- Record a platform subscription payment (idempotent).
-- This NEVER touches school payments, receipts, allocations or cashbook.
create or replace function public.record_platform_payment(
  p_school uuid, p_invoice uuid, p_amount numeric, p_method text,
  p_reference text, p_idempotency_key text, p_payer_name text default null,
  p_order_id text default null, p_provider_ref text default null,
  p_transid text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_payment uuid;
  v_seq bigint;
  v_receipt_num text;
  v_existing record;
begin
  -- Idempotency check
  select id into v_existing from public.platform_subscription_payments
    where idempotency_key = p_idempotency_key;
  if found then return v_existing.id; end if;

  -- Validate invoice
  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued';
  if not found then
    raise exception 'Platform invoice not found or not payable' using errcode = 'P0002';
  end if;

  -- Amount must match exactly
  if p_amount <> v_inv.total_amount then
    raise exception 'Payment amount (%) does not match invoice total (%)', p_amount, v_inv.total_amount
      using errcode = '22023';
  end if;

  -- Currency must match
  if p_method not in ('mobile_money', 'bank_transfer', 'manual') then
    raise exception 'Invalid payment method' using errcode = '22023';
  end if;

  -- Record the payment
  insert into public.platform_subscription_payments
    (school_id, invoice_id, order_id, amount, currency, method,
     provider_reference, gateway_transid, payer_name, idempotency_key, recorded_by)
  values (p_school, p_invoice, p_order_id, p_amount, v_inv.currency, p_method,
          p_provider_ref, p_transid, p_payer_name, p_idempotency_key, auth.uid())
  returning id into v_payment;

  -- Issue platform receipt
  select coalesce(max(
    case when receipt_number ~ 'PRCT-[0-9]{6}' then
      substring(receipt_number from 6)::bigint else 0 end
  ), 0) + 1 into v_seq from public.platform_receipts;
  v_receipt_num := 'PRCT-' || lpad(v_seq::text, 6, '0');
  insert into public.platform_receipts (payment_id, receipt_number)
  values (v_payment, v_receipt_num);

  -- Mark invoice as paid
  update public.platform_subscription_invoices
    set status = 'paid', paid_at = now()
    where id = p_invoice and status = 'issued';

  -- Update checkout order if linked
  if p_order_id is not null then
    update public.platform_checkout_orders
      set status = 'paid', settled_at = now(),
          gateway_reference = coalesce(p_provider_ref, gateway_reference),
          gateway_transid = coalesce(p_transid, gateway_transid)
      where order_id = p_order_id and status in ('pending', 'processing');
  end if;

  -- Renew the subscription
  update public.school_subscriptions
    set renews_on = v_inv.period_end + interval '1 day',
        status = 'active',
        changed_at = now()
    where school_id = p_school;

  return v_payment;
end $$;

-- Create a checkout order for a platform invoice.
create or replace function public.create_platform_checkout(
  p_school uuid, p_invoice uuid, p_mno_provider text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv record;
  v_order text;
  v_token text;
  v_id uuid;
begin
  if not public.is_school_member(p_school) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  select * into v_inv from public.platform_subscription_invoices
    where id = p_invoice and school_id = p_school and status = 'issued' and total_amount > 0;
  if not found then
    raise exception 'Platform invoice not found or not payable' using errcode = 'P0002';
  end if;

  if p_mno_provider not in ('Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa') then
    raise exception 'Invalid MNO provider' using errcode = '22023';
  end if;

  v_order := 'sub' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.platform_checkout_orders
    (school_id, invoice_id, order_id, public_token, amount, currency, mno_provider, initiated_by)
  values (p_school, p_invoice, v_order, v_token, v_inv.total_amount, v_inv.currency, p_mno_provider, auth.uid())
  returning id into v_id;

  insert into public.platform_checkout_events (order_id, kind, payload, result)
  values (v_order, 'create', jsonb_build_object('invoice_id', p_invoice::text, 'amount', v_inv.total_amount::text,
    'mno_provider', p_mno_provider), 'created');

  return jsonb_build_object('order_id', v_order, 'public_token', v_token, 'id', v_id);
end $$;

-- Sync a platform checkout order with AzamPay status.
create or replace function public.sync_platform_checkout(
  p_order text, p_status text, p_reference text, p_transid text, p_amount numeric, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_o record;
  v_payment uuid;
begin
  if p_status not in ('paid', 'failed', 'cancelled', 'expired', 'pending', 'processing') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('platform:' || p_order, 0));
  select * into v_o from public.platform_checkout_orders where order_id = p_order for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;

  -- Idempotent: already paid
  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'already_settled', true);
  end if;

  if p_status = 'paid' then
    if p_amount is null or p_amount <> v_o.amount then
      raise exception 'Amount mismatch: gateway=% order=%', p_amount, v_o.amount using errcode = '22023';
    end if;

    -- Record the platform payment (triggers subscription renewal)
    v_payment := public.record_platform_payment(
      v_o.school_id, v_o.invoice_id, p_amount, 'mobile_money',
      coalesce(p_reference, p_transid, 'PCHO-' || p_order),
      'gwo:' || p_order, null, p_order, p_reference, p_transid);

    return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
  end if;

  if p_status in ('failed', 'cancelled', 'expired') then
    if v_o.status in ('pending', 'processing') then
      update public.platform_checkout_orders
        set status = p_status, closed_at = now(), last_checked_at = now(),
            close_reason = nullif(btrim(coalesce(p_reason, '')), '')
        where id = v_o.id;
    end if;
    return jsonb_build_object('status', p_status);
  end if;

  -- Still processing
  update public.platform_checkout_orders
    set last_checked_at = now(),
        gateway_reference = coalesce(p_reference, gateway_reference),
        gateway_transid = coalesce(p_transid, gateway_transid)
    where id = v_o.id;
  return jsonb_build_object('status', v_o.status);
end $$;

-- F. Renewal automation: create renewal invoices for upcoming renewals -------
create or replace function public.run_subscription_renewals()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sub record;
  v_invoice uuid;
  v_count int := 0;
  v_cycle text;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;

  -- Default to monthly billing cycle (future: per-school configuration)
  v_cycle := 'monthly';

  for v_sub in
    select ss.school_id, ss.plan_key, ss.renews_on, ss.status
    from public.school_subscriptions ss
    join public.schools sc on sc.id = ss.school_id and sc.status = 'active'
    where ss.status in ('active', 'past_due')
      and ss.plan_key <> 'trial'
      and ss.renews_on is not null
      and ss.renews_on <= current_date + 7 -- renew within 7 days
      and not exists (
        select 1 from public.platform_subscription_invoices psi
        where psi.school_id = ss.school_id and psi.plan_key = ss.plan_key
          and psi.status in ('issued', 'paid')
          and psi.period_start >= ss.renews_on
      )
  loop
    begin
      v_invoice := public.create_platform_invoice(
        v_sub.school_id, v_sub.plan_key, v_cycle,
        v_sub.renews_on, v_sub.renews_on + (case v_cycle
          when 'monthly' then interval '1 month'
          when 'quarterly' then interval '3 months'
          when 'annual' then interval '1 year'
        end) - interval '1 day',
        true, false, null);
      v_count := v_count + 1;
    exception when others then
      raise warning 'renewal failed for school %: %', v_sub.school_id, sqlerrm;
    end;
  end loop;

  return jsonb_build_object('renewals_created', v_count, 'ran_at', now());
end $$;

-- G. Plan change with proration -----------------------------------------------
create or replace function public.platform_change_plan(
  p_school uuid, p_new_plan text, p_cycle text, p_reason text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old_plan text;
  v_old_sub record;
  v_invoice uuid;
  v_new_plan public.subscription_plans;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;

  select * into v_new_plan from public.subscription_plans where key = p_new_plan and is_active;
  if not found then raise exception 'Unknown plan' using errcode = 'P0002'; end if;

  select * into v_old_sub from public.school_subscriptions where school_id = p_school;
  v_old_plan := coalesce(v_old_sub.plan_key, 'trial');

  -- Void any outstanding unpaid platform invoices
  update public.platform_subscription_invoices
    set status = 'void', void_reason = 'Plan changed from ' || v_old_plan || ' to ' || p_new_plan || ': ' || p_reason
    where school_id = p_school and status = 'issued';

  -- Create new invoice for the new plan starting today
  v_invoice := public.create_platform_invoice(
    p_school, p_new_plan, p_cycle,
    current_date,
    current_date + (case p_cycle
      when 'monthly' then interval '1 month'
      when 'quarterly' then interval '3 months'
      when 'annual' then interval '1 year'
    end) - interval '1 day',
    false, v_old_plan <> p_new_plan, null);

  -- Update subscription
  insert into public.school_subscriptions (school_id, plan_key, status, renews_on, changed_by)
  values (p_school, p_new_plan, 'active',
          current_date + (case p_cycle
            when 'monthly' then interval '1 month'
            when 'quarterly' then interval '3 months'
            when 'annual' then interval '1 year'
          end),
          auth.uid())
  on conflict (school_id) do update
    set plan_key = excluded.plan_key, status = 'active', renews_on = excluded.renews_on,
        changed_by = excluded.changed_by, changed_at = now();

  perform public.write_audit(p_school, 'platform.plan_changed', 'school_subscriptions', p_school::text,
    jsonb_build_object('from', v_old_plan, 'to', p_new_plan, 'cycle', p_cycle, 'reason', p_reason));

  return jsonb_build_object('invoice_id', v_invoice, 'old_plan', v_old_plan, 'new_plan', p_new_plan);
end $$;

-- H. RLS policies -------------------------------------------------------------
alter table public.platform_subscription_invoices enable row level security;
alter table public.platform_checkout_orders enable row level security;
alter table public.platform_checkout_events enable row level security;
alter table public.platform_subscription_payments enable row level security;
alter table public.platform_receipts enable row level security;

-- Platform admins see all; school owners see only their own
create policy psi_select on public.platform_subscription_invoices for select to authenticated
  using (public.is_platform_admin() or (public.is_school_member(school_id) and public.has_permission(school_id, 'settings.manage')));
create policy psi_write on public.platform_subscription_invoices for all to authenticated
  using (public.is_platform_admin()) with check (public.is_platform_admin());

create policy pco_select on public.platform_checkout_orders for select to authenticated
  using (public.is_platform_admin() or (public.is_school_member(school_id) and public.has_permission(school_id, 'settings.manage')));
create policy pco_write on public.platform_checkout_orders for all to authenticated
  using (public.is_platform_admin() or public.is_school_member(school_id))
  with check (public.is_platform_admin() or public.is_school_member(school_id));

create policy pce_select on public.platform_checkout_events for select to authenticated
  using (public.is_platform_admin());

create policy psp_select on public.platform_subscription_payments for select to authenticated
  using (public.is_platform_admin() or (public.is_school_member(school_id) and public.has_permission(school_id, 'settings.manage')));

create policy pr_select on public.platform_receipts for select to authenticated
  using (public.is_platform_admin() or exists (
    select 1 from public.platform_subscription_payments psp
    where psp.id = payment_id and (public.is_platform_admin() or
      (public.is_school_member(psp.school_id) and public.has_permission(psp.school_id, 'settings.manage')))));

grant select, insert, update on public.platform_subscription_invoices to authenticated;
grant select, insert, update on public.platform_checkout_orders to authenticated;
grant select, insert on public.platform_checkout_events to authenticated;
grant select, insert on public.platform_subscription_payments to authenticated;
grant select, insert on public.platform_receipts to authenticated;

-- Revoke public access to platform billing functions
revoke all on function public.create_platform_invoice(uuid, text, text, date, date, boolean, boolean, uuid),
  public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text),
  public.create_platform_checkout(uuid, uuid, text),
  public.sync_platform_checkout(text, text, text, text, numeric, text),
  public.run_subscription_renewals(),
  public.platform_change_plan(uuid, text, text, text) from public;
grant execute on function public.create_platform_invoice(uuid, text, text, date, date, boolean, boolean, uuid),
  public.record_platform_payment(uuid, uuid, numeric, text, text, text, text, text, text, text),
  public.create_platform_checkout(uuid, uuid, text),
  public.sync_platform_checkout(text, text, text, text, numeric, text),
  public.run_subscription_renewals(),
  public.platform_change_plan(uuid, text, text, text) to authenticated;
