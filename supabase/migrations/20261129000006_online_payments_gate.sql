-- ============================================================================
-- Online payments (item 5): double safety gate + settlement robustness.
--
-- 1) payment_gateways: credentials rows are settings.manage-only. Previously
--    anyone with finance.record_payment (bursar-level) could SELECT the raw
--    api_secret / webhook_secret — a live-credential leak to a role that never
--    needs it.
-- 2) Secret columns widen to 500 chars so AES-256-GCM ciphertext fits.
-- 3) system_settings.online_payments_enabled stays 'off' until the pilot is
--    approved; create_gateway_order refuses to mint orders while it is off.
-- 4) Secrets may be stored enc:v1-encrypted by the app (PAYMENT_SECRET_KEY);
--    the webhook/actions decrypt in service code. Legacy plaintext rows are
--    re-encrypted by `npm run secrets:reencrypt`.
-- 5) sync_gateway_order: if the initiator has since lost finance.record_payment
--    (member removed), settlement falls back to another ACTIVE member who holds
--    it (owners preferred) instead of stranding money in 'processing' forever.
-- ============================================================================

drop policy if exists payment_gateways_read on public.payment_gateways;
create policy payment_gateways_read on public.payment_gateways for select to authenticated
  using (public.has_permission(school_id, 'settings.manage'));

alter table public.payment_gateways drop constraint if exists payment_gateways_api_key_check;
alter table public.payment_gateways drop constraint if exists payment_gateways_api_secret_check;
alter table public.payment_gateways drop constraint if exists payment_gateways_webhook_secret_check;
alter table public.payment_gateways add constraint payment_gateways_api_key_check
  check (char_length(btrim(api_key)) between 4 and 500);
alter table public.payment_gateways add constraint payment_gateways_api_secret_check
  check (char_length(btrim(api_secret)) between 4 and 500);
alter table public.payment_gateways add constraint payment_gateways_webhook_secret_check
  check (webhook_secret is null or char_length(btrim(webhook_secret)) between 8 and 500);

insert into public.system_settings (key, value) values ('online_payments_enabled', 'off')
on conflict (key) do nothing;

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

create or replace function public.sync_gateway_order(
  p_school uuid, p_order text, p_status text, p_reference text, p_transid text,
  p_amount numeric, p_payer text, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_o public.gateway_orders%rowtype;
  v_payment uuid;
  v_ref text;
  v_actor uuid;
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
    -- Settle as the initiator; if they can no longer record payments (member
    -- removed since the order was made), fall back to another ACTIVE member
    -- holding the permission, owners first. Money must never stall.
    v_actor := v_o.initiated_by;
    if not exists (
      select 1
      from public.school_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
      join public.role_permissions rp on rp.school_id = r.school_id and rp.role_id = r.id
      join public.permissions p on p.id = rp.permission_id and p.key = 'finance.record_payment'
      where m.school_id = p_school and m.user_id = v_actor and m.status = 'active'
    ) then
      select m.user_id into v_actor
      from public.school_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.roles r on r.id = mr.role_id and r.school_id = m.school_id
      join public.role_permissions rp on rp.school_id = r.school_id and rp.role_id = r.id
      join public.permissions p on p.id = rp.permission_id and p.key = 'finance.record_payment'
      where m.school_id = p_school and m.status = 'active'
      order by case when r.key = 'school_owner' then 0 else 1 end, m.created_at
      limit 1;
    end if;
    if v_actor is null then
      raise exception 'No active member with finance.record_payment remains in this school' using errcode = '55000';
    end if;
    perform set_config('request.jwt.claim.sub', v_actor::text, true);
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
                               'transid', p_transid, 'settled_as', v_actor::text), 'settled:' || v_payment::text);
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
