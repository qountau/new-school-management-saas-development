-- ============================================================================
-- S2-011 (Medium): two concurrent renewal runs billed a school twice.
--
-- run_subscription_renewals() deduplicates with a read-then-insert guard:
--
--     and not exists (select 1 from platform_subscription_invoices psi
--                      where psi.school_id = ss.school_id and psi.plan_key = ss.plan_key
--                        and psi.status in ('issued','paid')
--                        and psi.period_start >= ss.renews_on)
--
-- Under READ COMMITTED two overlapping cron/worker runs both evaluate that guard
-- before either commits, so both insert. Measured (two real connections, same
-- instant):
--     outcomes: [{renewals_created:1, failed:0}, {renewals_created:1, failed:0}]
--     renewal invoice groups for period 2026-12-06: n = 2
-- i.e. the school is billed twice for one period. create_platform_invoice() has
-- no uniqueness of its own, so nothing in the database prevented it.
--
-- Fix, two layers:
--   1. The database refuses a second live invoice for the same
--      (school, plan, period_start). Partially unique, so a VOID invoice never
--      blocks a correction, and historical rows without plan_key are untouched.
--   2. create_platform_invoice() serialises per (school, plan, period) and
--      returns the existing live invoice instead of raising, so the worker stays
--      idempotent and its "failed" counter is not inflated by a benign race.
--
-- Historical duplicates: this migration does NOT rewrite any financial row. If a
-- production database already contains duplicates, the index creation fails
-- loudly and the operator must resolve them deliberately (void the surplus
-- invoice). That is the correct outcome: silently deleting money rows would be
-- worse than a failed migration.
--
-- Rollback/recovery: drop the index and re-create the previous function body.
-- No data is modified, so reverting is safe but re-opens the double-billing race.
-- ============================================================================

begin;

-- 1. One live invoice per (school, plan, period).
create unique index if not exists platform_subscription_invoices_live_period
  on public.platform_subscription_invoices (school_id, plan_key, period_start)
  where plan_key is not null and status <> 'void';

comment on index public.platform_subscription_invoices_live_period is
  'S2-011: a school can hold at most one non-void invoice per plan and period, so concurrent renewal runs cannot bill twice.';

-- 2. Serialise creation and make concurrent creation idempotent.
create or replace function public.create_platform_invoice(
  p_school uuid, p_plan_key text, p_cycle text, p_period_start date, p_period_end date,
  p_is_renewal boolean default false, p_is_proration boolean default false,
  p_previous_invoice uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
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

  -- S2-011: serialise per (school, plan, period) so two workers cannot both pass
  -- the "no invoice yet" check below.
  perform pg_advisory_xact_lock(
    hashtextextended('platform-invoice:' || p_school::text || ':' || p_plan_key || ':' || p_period_start::text, 0));

  select id into v_invoice
    from public.platform_subscription_invoices
   where school_id = p_school and plan_key = p_plan_key and period_start = p_period_start
     and status <> 'void'
   order by issued_on
   limit 1;
  if v_invoice is not null then
    -- Idempotent: the live invoice for this period already exists. Returning it
    -- keeps the renewal worker's counters honest instead of reporting a failure.
    return v_invoice;
  end if;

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
end $function$;

comment on function public.create_platform_invoice(uuid, text, text, date, date, boolean, boolean, uuid) is
  'S2-011: idempotent per (school, plan, period_start) — returns the existing non-void invoice instead of minting a duplicate.';

commit;
