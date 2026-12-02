-- Batch 15: Online payments (Selcom gateway).
--
-- Adds a payment-gateway layer on top of the existing finance core:
--   * payment_gateways  – per-school gateway credentials (Selcom first).
--   * gateway_orders    – one row per online payment request created by staff.
--   * gateway_events    – append-only log of every gateway interaction.
--
-- Design rules (same as the rest of the finance module):
--   * All money keeps flowing through public.record_payment(), so receipts,
--     allocations and idempotency behave exactly like a manually recorded
--     payment. Nothing in this batch changes existing tables.
--   * Settlement is idempotent: replayed webhooks or repeated status checks
--     return the original payment instead of creating a second one.
--   * Amounts are never trusted from the callback payload alone; the app
--     layer must confirm the amount against the gateway's own order-status
--     API before calling sync_gateway_order with p_status = 'paid'.
--   * Row level security: staff see orders through the same
--     can_view_student_finance() rule as payments; parents see online orders
--     for their own children. Only the gateway functions write.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.payment_gateways (
  school_id uuid primary key references public.schools (id) on delete cascade,
  provider text not null default 'selcom' check (provider in ('selcom')),
  -- Selcom issues the real gateway URL together with the API credentials.
  base_url text not null check (base_url ~ '^https?://[a-z0-9.\-]+(:[0-9]+)?(/.*)?$'),
  vendor_id text not null check (char_length(btrim(vendor_id)) between 2 and 60),
  api_key text not null check (char_length(btrim(api_key)) between 4 and 200),
  api_secret text not null check (char_length(btrim(api_secret)) between 4 and 200),
  webhook_secret text check (webhook_secret is null or char_length(btrim(webhook_secret)) between 8 and 200),
  is_active boolean not null default true,
  updated_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  updated_at timestamptz not null default now()
);

create table public.gateway_orders (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  student_id uuid not null,
  invoice_id uuid,
  -- Our reference, sent to the gateway as order_id. Unique per school.
  order_id text not null check (order_id ~ '^pay[0-9]{6}-[0-9a-z]{4,16}$'),
  -- Unguessable URL token for the public payment-status page (/pay/<token>).
  public_token text not null check (char_length(public_token) between 16 and 64),
  provider text not null default 'selcom' check (provider in ('selcom')),
  amount numeric(14, 2) not null check (amount > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  buyer_name text check (buyer_name is null or char_length(buyer_name) <= 160),
  buyer_phone text check (buyer_phone is null or buyer_phone ~ '^\+[0-9]{10,15}$'),
  buyer_email text check (buyer_email is null or (buyer_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(buyer_email) <= 200)),
  status text not null default 'pending' check (status in ('pending', 'processing', 'paid', 'failed', 'cancelled', 'expired')),
  payment_url text,
  gateway_reference text,
  gateway_transid text,
  payment_id uuid,
  initiated_by uuid not null references auth.users (id) on delete restrict,
  initiated_at timestamptz not null default now(),
  last_checked_at timestamptz,
  settled_at timestamptz,
  closed_at timestamptz,
  close_reason text check (close_reason is null or char_length(close_reason) <= 300),
  foreign key (school_id, student_id) references public.students (school_id, id),
  foreign key (school_id, invoice_id) references public.invoices (school_id, id),
  foreign key (school_id, payment_id) references public.payments (school_id, id),
  unique (school_id, order_id),
  unique (public_token)
);
create index gateway_orders_student_idx on public.gateway_orders (school_id, student_id, initiated_at desc);
create index gateway_orders_status_idx on public.gateway_orders (school_id, status);
create index gateway_orders_payment_idx on public.gateway_orders (school_id, payment_id);

create table public.gateway_events (
  id bigint generated always as identity primary key,
  school_id uuid not null,
  order_id text not null,
  kind text not null check (kind in ('create', 'webhook', 'sync', 'cancel', 'error')),
  payload jsonb not null default '{}'::jsonb,
  result text,
  created_at timestamptz not null default now(),
  foreign key (school_id, order_id) references public.gateway_orders (school_id, order_id) on delete restrict
);
create index gateway_events_order_idx on public.gateway_events (school_id, order_id, id);

-- The event log is evidence: nothing may be edited or removed from it.
create or replace function public.gateway_events_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'gateway_events is append-only' using errcode = 'P0001';
end $$;

create trigger gateway_events_immutable before update or delete on public.gateway_events
  for each row execute function public.gateway_events_immutable();

-- ---------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------

-- Create an online payment request. Returns order_id + the public token so
-- the caller can build the hosted-checkout / status URLs. Permission and
-- balance checks happen here, exactly like a manual payment.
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

  -- Randomness comes from gen_random_uuid() (portable; gen_random_bytes needs pgcrypto).
  v_order := 'pay' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
  v_token := replace(gen_random_uuid()::text, '-', '');

  insert into public.gateway_orders
    (school_id, student_id, invoice_id, order_id, public_token, provider, amount, currency,
     buyer_name, buyer_phone, buyer_email, initiated_by)
  values (p_school, p_student, p_invoice, v_order, v_token, 'selcom', p_amount, v_currency,
          nullif(btrim(coalesce(p_buyer_name, '')), ''), p_buyer_phone,
          nullif(btrim(coalesce(p_buyer_email, '')), ''), auth.uid());

  insert into public.gateway_events (school_id, order_id, kind, payload, result)
  values (p_school, v_order, 'create',
          jsonb_build_object('amount', p_amount::text, 'currency', v_currency,
                             'student_id', p_student::text, 'invoice_id', p_invoice::text),
          'created');

  return jsonb_build_object('order_id', v_order, 'public_token', v_token);
end $$;

-- Store the hosted-checkout details returned by the gateway. Only moves a
-- pending order forward; returns false when the order is already closed.
create or replace function public.gateway_order_attach_checkout(
  p_school uuid, p_order text, p_url text, p_reference text, p_transid text
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.gateway_orders
     set payment_url = nullif(btrim(coalesce(p_url, '')), ''),
         gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
         gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid),
         status = case when status = 'pending' then 'processing' else status end,
         last_checked_at = now()
   where school_id = p_school and order_id = p_order and status in ('pending', 'processing');
  if not found then
    return false;
  end if;
  insert into public.gateway_events (school_id, order_id, kind, payload, result)
  values (p_school, p_order, 'create',
          jsonb_build_object('payment_url', p_url, 'reference', p_reference, 'transid', p_transid), 'checkout-attached');
  return true;
end $$;

-- The state machine. Called (a) by the webhook after the gateway's own
-- order-status API confirms the outcome, and (b) by the staff "sync" action.
--   p_status: 'paid' | 'failed' | 'cancelled' | 'expired' | 'pending' | 'processing'
-- Settling re-uses public.record_payment() under the order initiator's
-- identity, so receipts/allocations/idempotency match the manual flow.
create or replace function public.sync_gateway_order(
  p_school uuid, p_order text, p_status text, p_reference text, p_transid text,
  p_amount numeric, p_payer text, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_o public.gateway_orders%rowtype;
  v_payment uuid;
  v_ref text;
begin
  if p_status not in ('paid', 'failed', 'cancelled', 'expired', 'pending', 'processing') then
    raise exception 'Invalid gateway status' using errcode = '22023';
  end if;

  -- Serialise webhook + staff sync racing on the same order.
  perform pg_advisory_xact_lock(hashtextextended(p_school::text || ':' || p_order, 0));
  select * into v_o from public.gateway_orders
    where school_id = p_school and order_id = p_order for update;
  if not found then
    raise exception 'Gateway order not found' using errcode = 'P0002';
  end if;

  -- Idempotent replay: an already-settled order always answers with its payment.
  if v_o.status = 'paid' then
    return jsonb_build_object('status', 'paid', 'payment_id', v_o.payment_id);
  end if;

  if p_status = 'paid' then
    if p_amount is null or p_amount <> v_o.amount then
      raise exception 'Gateway amount does not match the order' using errcode = '22023';
    end if;
    v_ref := coalesce(nullif(btrim(coalesce(p_transid, '')), ''),
                      nullif(btrim(coalesce(p_reference, '')), ''),
                      'GWO-' || p_order);
    -- record_payment() checks permissions and idempotency as the initiator.
    perform set_config('request.jwt.claim.sub', v_o.initiated_by::text, true);
    v_payment := public.record_payment(p_school, v_o.student_id, p_amount, 'mobile_money', v_ref,
                                       current_date, p_payer, 'gwo:' || v_o.order_id, v_o.invoice_id);
    update public.gateway_orders
       set status = 'paid', payment_id = v_payment,
           gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
           gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid),
           buyer_name = coalesce(nullif(btrim(coalesce(p_payer, '')), ''), buyer_name),
           settled_at = now(), last_checked_at = now(),
           closed_at = null, close_reason = null
     where id = v_o.id;
    insert into public.gateway_events (school_id, order_id, kind, payload, result)
    values (p_school, p_order, 'sync',
            jsonb_build_object('gateway_status', 'paid', 'amount', p_amount::text, 'reference', p_reference,
                               'transid', p_transid), 'settled:' || v_payment::text);
    return jsonb_build_object('status', 'paid', 'payment_id', v_payment);
  end if;

  if p_status in ('failed', 'cancelled', 'expired') then
    if v_o.status in ('pending', 'processing') then
      update public.gateway_orders
         set status = p_status, closed_at = now(), last_checked_at = now(),
             close_reason = nullif(btrim(coalesce(p_reason, '')), '')
       where id = v_o.id;
      insert into public.gateway_events (school_id, order_id, kind, payload, result)
      values (p_school, p_order, 'sync',
              jsonb_build_object('gateway_status', p_status, 'reason', p_reason), p_status);
    end if;
    return jsonb_build_object('status', p_status, 'payment_id', null);
  end if;

  -- Still open: just remember when we last heard from the gateway.
  update public.gateway_orders
     set last_checked_at = now(),
         gateway_reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), gateway_reference),
         gateway_transid = coalesce(nullif(btrim(coalesce(p_transid, '')), ''), gateway_transid)
   where id = v_o.id;
  return jsonb_build_object('status', v_o.status, 'payment_id', null);
end $$;

-- Service path for the webhook: resolve an incoming order_id to its school
-- and gateway credentials. Owner-only (the webhook route runs with the
-- database owner connection and never has a user session).
create or replace function public.gateway_order_config(p_order text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'school_id', o.school_id, 'order_id', o.order_id, 'order_status', o.status,
    'amount', o.amount::text, 'currency', o.currency,
    'provider', g.provider, 'base_url', g.base_url, 'vendor_id', g.vendor_id,
    'api_key', g.api_key, 'api_secret', g.api_secret,
    'webhook_secret', g.webhook_secret, 'is_active', g.is_active)
  from public.gateway_orders o
  left join public.payment_gateways g on g.school_id = o.school_id
  where o.order_id = p_order
$$;

-- Public payment page (/pay/<token>): the token is the capability, so only
-- minimal, non-sensitive fields are exposed.
create or replace function public.public_gateway_order(p_token text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'order_id', o.order_id, 'status', o.status, 'amount', o.amount::text, 'currency', o.currency,
    'payment_url', o.payment_url, 'created_at', o.initiated_at, 'buyer_name', o.buyer_name,
    'school_name', s.name,
    'student_name', st.first_name || ' ' || left(coalesce(st.last_name, ''), 1) || '.',
    'invoice_number', i.invoice_number,
    'receipt_number', r.receipt_number, 'received_on', p.received_on)
  from public.gateway_orders o
  join public.schools s on s.id = o.school_id
  join public.students st on st.school_id = o.school_id and st.id = o.student_id
  left join public.invoices i on i.school_id = o.school_id and i.id = o.invoice_id
  left join public.payments p on p.school_id = o.school_id and p.id = o.payment_id
  left join public.receipts r on r.school_id = o.school_id and r.payment_id = o.payment_id
  where o.public_token = p_token
$$;

-- Append an entry to the event log from the service path (owner-only).
create or replace function public.log_gateway_event(
  p_school uuid, p_order text, p_kind text, p_payload jsonb, p_result text
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_kind not in ('create', 'webhook', 'sync', 'cancel', 'error') then
    raise exception 'Invalid event kind' using errcode = '22023';
  end if;
  insert into public.gateway_events (school_id, order_id, kind, payload, result)
  values (p_school, p_order, p_kind, coalesce(p_payload, '{}'::jsonb), nullif(btrim(coalesce(p_result, '')), ''));
end $$;

-- ---------------------------------------------------------------------------
-- Row level security & grants
-- ---------------------------------------------------------------------------

alter table public.payment_gateways enable row level security;
create policy payment_gateways_read on public.payment_gateways for select to authenticated
  using (public.has_permission(school_id, 'settings.manage') or public.has_permission(school_id, 'finance.record_payment'));
create policy payment_gateways_write on public.payment_gateways for all to authenticated
  using (public.has_permission(school_id, 'settings.manage'))
  with check (public.has_permission(school_id, 'settings.manage'));

alter table public.gateway_orders enable row level security;
create policy gateway_orders_select on public.gateway_orders for select to authenticated
  using (public.can_view_student_finance(school_id, student_id) or public.has_permission(school_id, 'finance.view'));

alter table public.gateway_events enable row level security;
create policy gateway_events_select on public.gateway_events for select to authenticated
  using (public.has_permission(school_id, 'finance.record_payment'));

grant select, insert, update, delete on public.payment_gateways to authenticated;
grant select on public.gateway_orders to authenticated;
grant select on public.gateway_events to authenticated;

grant execute on function public.create_gateway_order(uuid, uuid, uuid, numeric, text, text, text),
  public.gateway_order_attach_checkout(uuid, text, text, text, text),
  public.sync_gateway_order(uuid, text, text, text, text, numeric, text, text)
  to authenticated;
revoke execute on function public.gateway_order_config(text), public.public_gateway_order(text),
  public.log_gateway_event(uuid, text, text, jsonb, text) from public;
