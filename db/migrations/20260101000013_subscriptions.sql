-- ============================================================================
-- BATCH 11 — SUBSCRIPTIONS AND USAGE LIMITS
-- Tables: subscription_plans, school_subscriptions.
-- Plans are platform reference data seeded here; a school has at most one
-- subscription row (upserted by a platform admin). Limits are enforced
-- SERVER-SIDE by the same functions the app calls (assert_*), so the UI and
-- the database agree even if the browser is bypassed.
-- The free plan is unlimited only in trials: no payment provider integration
-- exists yet (deliberate, pending an approved design), so "trial" and "paid"
-- differ only in limits, not billing.
-- ============================================================================

create table public.subscription_plans (
  key text primary key check (key ~ '^[a-z_]{3,20}$'),
  name text not null check (char_length(btrim(name)) between 2 and 60),
  description text not null check (char_length(description) <= 300),
  max_students int not null check (max_students between 1 and 200000),
  max_staff int not null check (max_staff between 1 and 10000),
  max_sms_per_month int not null check (max_sms_per_month between 0 and 1000000),
  price_monthly numeric(12, 2) not null default 0 check (price_monthly >= 0),
  is_active boolean not null default true,
  sort_order int not null default 0
);
insert into public.subscription_plans (key, name, description, max_students, max_staff, max_sms_per_month, price_monthly, sort_order) values
  ('trial',    'Trial',     'For evaluating ShuleDesk. Up to 150 students.',        150,   25,   250,     0.00, 1),
  ('standard', 'Standard',  'One campus, up to 600 students.',                      600,   60,   2000,  25000.00, 2),
  ('growth',   'Growth',    'Multiple campuses, up to 2000 students.',             2000,  200,  10000, 60000.00, 3);

create table public.school_subscriptions (
  school_id uuid primary key references public.schools (id) on delete cascade,
  plan_key text not null references public.subscription_plans (key) on delete restrict,
  status text not null default 'active' check (status in ('active', 'past_due', 'cancelled')),
  renews_on date,
  changed_by uuid references auth.users (id) on delete set null,
  changed_at timestamptz not null default now()
);

alter table public.subscription_plans enable row level security;
alter table public.school_subscriptions enable row level security;

-- Reference data readable by every signed-in member (the school needs to see
-- its own plan); rows are managed only by operator scripts / platform admins.
create policy subscription_plans_select on public.subscription_plans for select to authenticated using (true);
create policy school_subscriptions_select on public.school_subscriptions for select to authenticated
  using (public.is_school_member(school_id));

grant select on public.subscription_plans to authenticated;
grant select on public.school_subscriptions to authenticated;

-- The plan of a school, with defaults for schools registered before Batch 11
-- (treated as trial so existing deployments are never locked out unexpectedly).
create or replace function public.my_plan(p_school uuid)
returns public.subscription_plans language sql stable security definer set search_path = '' as $$
  select p.* from public.subscription_plans p
  where p.is_active and p.key = coalesce(
    (select s.plan_key from public.school_subscriptions s where s.school_id = p_school and s.status = 'active'),
    'trial')
$$;

-- Usage counters. Stable + SECURITY DEFINER so triggers and CHECK-adjacent
-- call sites can use them cheaply.
create or replace function public.usage_counts(p_school uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'students', (select count(*)::int from public.students where school_id = p_school and status = 'active'),
    'staff', (select count(*)::int from public.employees where school_id = p_school and status = 'active'),
    'sms', (select count(*)::int from public.message_outbox
             where school_id = p_school and channel = 'sms'
               and created_at >= date_trunc('month', current_date))
  );
$$;

-- (plpgsql cannot do func().column in an expression, so each assert reads the
-- plan into a local first.)
create or replace function public.assert_student_limit(p_school uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.subscription_plans;
begin
  v_plan := public.my_plan(p_school);
  if (public.usage_counts(p_school) ->> 'students')::int >= v_plan.max_students then
    raise exception 'Student limit reached for the % plan', v_plan.name using errcode = '54000';
  end if;
end $$;

create or replace function public.assert_staff_limit(p_school uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.subscription_plans;
begin
  v_plan := public.my_plan(p_school);
  if (public.usage_counts(p_school) ->> 'staff')::int >= v_plan.max_staff then
    raise exception 'Staff limit reached for the % plan', v_plan.name using errcode = '54000';
  end if;
end $$;

create or replace function public.assert_sms_limit(p_school uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.subscription_plans;
begin
  v_plan := public.my_plan(p_school);
  if (public.usage_counts(p_school) ->> 'sms')::int >= v_plan.max_sms_per_month then
    raise exception 'Monthly message limit reached for the % plan', v_plan.name using errcode = '54000';
  end if;
end $$;

-- Enforce the student cap at the database level: registering a student beyond
-- the plan's limit fails inside the same transaction as the INSERT.
create or replace function public.guard_student_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.assert_student_limit(new.school_id);
  return new;
end $$;
create trigger students_plan_limit before insert on public.students
  for each row execute function public.guard_student_limit();

create or replace function public.guard_staff_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.assert_staff_limit(new.school_id);
  return new;
end $$;
create trigger employees_plan_limit before insert on public.employees
  for each row execute function public.guard_staff_limit();

-- Enforce the SMS cap at the database level: send_message() queues rows, so
-- the trigger runs once per guardian message within the caller's transaction.
create or replace function public.guard_sms_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.channel = 'sms' then perform public.assert_sms_limit(new.school_id); end if;
  return new;
end $$;
create trigger message_outbox_plan_limit before insert on public.message_outbox
  for each row execute function public.guard_sms_limit();

-- Platform admin sets or changes a school's plan. Audited, reasons required.
create or replace function public.platform_set_school_plan(p_school uuid, p_plan text, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  if not exists (select 1 from public.subscription_plans where key = p_plan and is_active) then
    raise exception 'Unknown plan' using errcode = 'P0002';
  end if;
  insert into public.school_subscriptions (school_id, plan_key, status, renews_on, changed_by)
  values (p_school, p_plan, 'active', current_date + interval '1 month', auth.uid())
  on conflict (school_id) do update
    set plan_key = excluded.plan_key, status = 'active', renews_on = excluded.renews_on,
        changed_by = excluded.changed_by, changed_at = now();
  perform public.write_audit(p_school, 'platform.plan_changed', 'school_subscriptions', p_school::text,
    jsonb_build_object('plan', p_plan, 'reason', left(btrim(p_reason), 300)));
end $$;

revoke all on function public.my_plan(uuid), public.usage_counts(uuid), public.assert_student_limit(uuid),
  public.assert_staff_limit(uuid), public.assert_sms_limit(uuid), public.platform_set_school_plan(uuid, text, text) from public;
grant execute on function public.my_plan(uuid), public.usage_counts(uuid), public.assert_student_limit(uuid),
  public.assert_staff_limit(uuid), public.assert_sms_limit(uuid), public.platform_set_school_plan(uuid, text, text) to authenticated;
