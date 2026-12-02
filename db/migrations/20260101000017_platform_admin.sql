-- ============================================================================
-- Batch 13 — Platform administration (owner dashboard)
--
-- Everything the platform owner sees comes from SECURITY DEFINER functions that
-- first call platform_assert_admin(). They expose OPERATIONAL METADATA ONLY:
-- counts, plan/billing state, owner contact and audit events. No student,
-- guardian or finance records are ever returned.
--
--   platform_overview()            KPIs + attention counters (one aggregate query)
--   platform_directory(...)        searchable, filterable, sortable, paginated list
--   platform_school_detail(id)     one school: subscription, usage vs limits, owners, tickets
--   platform_audit_feed(...)       platform-level audit events (paginated)
--   platform_transition_school()   validated, locked, audited status change
--   check_school_subscription()    created ONLY if it does not already exist
--
-- Status model (schools.status): pending | active | suspended | closed.
-- "closed" is the archive state: nothing is deleted, the school just loses access.
-- ============================================================================

create or replace function public.platform_assert_admin() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform administrator access required' using errcode = '42501';
  end if;
end $$;

-- Platform plan-fee payments: what each school paid ShuleDesk (manual billing, fully audited).
create table if not exists public.platform_plan_payments (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  plan_key text not null references public.subscription_plans (key),
  months int not null check (months between 1 and 24),
  amount numeric(14, 2) not null check (amount > 0),
  method text not null check (method in ('cash', 'bank_transfer', 'mobile_money', 'cheque')),
  reference text,
  paid_through date not null,
  recorded_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists platform_plan_payments_ref_idx on public.platform_plan_payments (method, lower(reference)) where reference is not null;
create index if not exists platform_plan_payments_school_idx on public.platform_plan_payments (school_id, created_at desc);
alter table public.platform_plan_payments enable row level security;
alter table public.platform_plan_payments force row level security;
create policy platform_plan_payments_select on public.platform_plan_payments for select to authenticated using (public.is_platform_admin());
grant select on public.platform_plan_payments to authenticated;

-- ---------------------------------------------------------------------------
-- Overview
-- ---------------------------------------------------------------------------
create or replace function public.platform_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  perform public.platform_assert_admin();
  with s as (
    select sc.id, sc.status, sc.created_at, ss.plan_key, ss.status as sub_status, ss.renews_on, p.price_monthly
    from public.schools sc
    left join public.school_subscriptions ss on ss.school_id = sc.id
    left join public.subscription_plans p on p.key = ss.plan_key
  ), live as (select * from s where status <> 'closed')
  select jsonb_build_object(
    'schools_live',       (select count(*) from live),
    'schools_active',     (select count(*) from live where status = 'active'),
    'schools_pending',    (select count(*) from live where status = 'pending'),
    'schools_suspended',  (select count(*) from live where status = 'suspended'),
    'schools_closed',     (select count(*) from s where status = 'closed'),
    'new_30d',            (select count(*) from live where created_at >= now() - interval '30 days'),
    'subs_active',        (select count(*) from live where sub_status = 'active'),
    'subs_past_due',      (select count(*) from live where sub_status = 'past_due'),
    'subs_cancelled',     (select count(*) from live where sub_status = 'cancelled'),
    'subs_none',          (select count(*) from live where sub_status is null),
    'subs_expiring_30d',  (select count(*) from live where sub_status = 'active'
                              and renews_on between current_date and current_date + 30),
    'subs_overdue',       (select count(*) from live where sub_status = 'active' and renews_on < current_date),
    'mrr',                (select coalesce(sum(price_monthly), 0) from live where status = 'active' and sub_status = 'active'),
    'collected_30d',      (select coalesce(sum(amount), 0) from public.platform_plan_payments where created_at >= now() - interval '30 days'),
    'students',           (select count(*) from public.students st join live l on l.id = st.school_id where st.status = 'active'),
    'members',            (select count(*) from public.school_memberships m join live l on l.id = m.school_id where m.status = 'active'),
    'schools_no_owner',   (select count(*) from live l where l.status = 'active' and not exists (
                              select 1 from public.school_memberships m
                              join public.membership_roles mr on mr.membership_id = m.id
                              join public.roles ro on ro.id = mr.role_id
                              where m.school_id = l.id and m.status = 'active' and ro.key = 'school_owner')),
    'tickets_open',       (select count(*) from public.support_tickets where status in ('open', 'in_progress')),
    'tickets_high',       (select count(*) from public.support_tickets where status in ('open', 'in_progress') and priority = 'high'),
    'plans',              (select coalesce(jsonb_agg(jsonb_build_object('key', pl.key, 'name', pl.name, 'schools', coalesce(c.n, 0)) order by pl.sort_order), '[]'::jsonb)
                           from public.subscription_plans pl
                           left join (select plan_key, count(*) n from live where sub_status = 'active' group by plan_key) c on c.plan_key = pl.key
                           where pl.is_active),
    'as_of',              now()
  ) into r;
  return r;
end $$;

-- ---------------------------------------------------------------------------
-- Directory
-- ---------------------------------------------------------------------------
create or replace function public.platform_directory(
  p_q text default null, p_status text default null, p_sub text default null, p_plan text default null,
  p_sort text default 'created', p_dir text default 'desc', p_limit int default 20, p_offset int default 0
) returns table (
  id uuid, name text, slug text, school_type text, status text, region text, created_at timestamptz,
  students int, members int, plan_key text, plan_name text, sub_status text, renews_on date, total_count bigint
) language plpgsql stable security definer set search_path = '' as $$
declare
  v_q text := nullif(btrim(coalesce(p_q, '')), '');
  v_pat text;
  v_limit int := least(greatest(coalesce(p_limit, 20), 1), 100);
  v_offset int := greatest(coalesce(p_offset, 0), 0);
  v_dir text := case when lower(coalesce(p_dir, '')) = 'asc' then 'asc' else 'desc' end;
begin
  perform public.platform_assert_admin();
  if v_q is not null then v_pat := '%' || replace(replace(replace(left(v_q, 80), '\', '\\'), '%', '\%'), '_', '\_') || '%'; end if;
  return query
  with base as (
    select sc.id, sc.name, sc.slug, sc.school_type, sc.status, sc.region, sc.created_at,
           (select count(*)::int from public.students st where st.school_id = sc.id and st.status = 'active') as students,
           (select count(*)::int from public.school_memberships m where m.school_id = sc.id and m.status = 'active') as members,
           ss.plan_key, pl.name as plan_name, ss.status as sub_status, ss.renews_on
    from public.schools sc
    left join public.school_subscriptions ss on ss.school_id = sc.id
    left join public.subscription_plans pl on pl.key = ss.plan_key
  )
  select b.id, b.name, b.slug, b.school_type, b.status, b.region, b.created_at, b.students, b.members,
         b.plan_key, b.plan_name, b.sub_status, b.renews_on, count(*) over ()
  from base b
  where (v_pat is null or b.name ilike v_pat or b.slug ilike v_pat or coalesce(b.region, '') ilike v_pat)
    and case coalesce(nullif(p_status, ''), 'live')
          when 'live' then b.status <> 'closed'
          when 'all' then true
          else b.status = p_status end
    and case coalesce(nullif(p_sub, ''), 'any')
          when 'any' then true
          when 'none' then b.sub_status is null
          when 'expiring' then b.sub_status = 'active' and b.renews_on between current_date and current_date + 30
          when 'overdue' then b.sub_status = 'active' and b.renews_on < current_date
          else b.sub_status = p_sub end
    and (nullif(p_plan, '') is null or b.plan_key = p_plan)
  order by
    case when p_sort = 'name' and v_dir = 'asc' then b.name end asc,
    case when p_sort = 'name' and v_dir = 'desc' then b.name end desc,
    case when p_sort = 'students' and v_dir = 'asc' then b.students end asc,
    case when p_sort = 'students' and v_dir = 'desc' then b.students end desc,
    case when p_sort = 'renewal' and v_dir = 'asc' then b.renews_on end asc nulls last,
    case when p_sort = 'renewal' and v_dir = 'desc' then b.renews_on end desc nulls last,
    case when p_sort = 'created' and v_dir = 'asc' then b.created_at end asc,
    b.created_at desc, b.id
  limit v_limit offset v_offset;
end $$;

-- ---------------------------------------------------------------------------
-- School detail
-- ---------------------------------------------------------------------------
create or replace function public.platform_school_detail(p_school uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  perform public.platform_assert_admin();
  select jsonb_build_object(
    'school', jsonb_build_object('id', sc.id, 'name', sc.name, 'slug', sc.slug, 'school_type', sc.school_type,
              'status', sc.status, 'registration_number', sc.registration_number, 'email', sc.email, 'phone', sc.phone,
              'region', sc.region, 'district', sc.district, 'created_at', sc.created_at),
    'subscription', case when ss.school_id is null then null else jsonb_build_object(
              'plan_key', ss.plan_key, 'plan_name', pl.name, 'status', ss.status, 'renews_on', ss.renews_on,
              'price_monthly', pl.price_monthly, 'changed_at', ss.changed_at, 'changed_by', cb.full_name,
              'max_students', pl.max_students, 'max_staff', pl.max_staff, 'max_sms', pl.max_sms_per_month) end,
    'usage', jsonb_build_object(
              'students', (select count(*) from public.students where school_id = sc.id and status = 'active'),
              'students_30d', (select count(*) from public.students where school_id = sc.id and created_at >= now() - interval '30 days'),
              'staff', (select count(*) from public.employees where school_id = sc.id and status = 'active'),
              'members', (select count(*) from public.school_memberships where school_id = sc.id and status = 'active'),
              'campuses', (select count(*) from public.campuses where school_id = sc.id),
              'sms_month', (public.usage_counts(sc.id) ->> 'sms')::int),
    'owners', (select coalesce(jsonb_agg(jsonb_build_object('name', p.full_name, 'email', u.email, 'phone', p.phone, 'since', m.created_at)
                                         order by m.created_at), '[]'::jsonb)
               from public.school_memberships m
               join public.membership_roles mr on mr.membership_id = m.id
               join public.roles ro on ro.id = mr.role_id and ro.key = 'school_owner'
               left join public.profiles p on p.id = m.user_id
               left join auth.users u on u.id = m.user_id
               where m.school_id = sc.id and m.status = 'active'),
    'plan_payments', (select coalesce(jsonb_agg(pp order by pp.created_at desc), '[]'::jsonb) from (
                        select amount, method, reference, months, paid_through, created_at
                        from public.platform_plan_payments where school_id = sc.id order by created_at desc limit 10) pp),
    'tickets', jsonb_build_object(
              'open', (select count(*) from public.support_tickets where school_id = sc.id and status in ('open', 'in_progress')),
              'total', (select count(*) from public.support_tickets where school_id = sc.id),
              'recent', (select coalesce(jsonb_agg(t order by t.created_at desc), '[]'::jsonb) from (
                           select ticket_number, subject, status, priority, created_at
                           from public.support_tickets where school_id = sc.id order by created_at desc limit 5) t))
  ) into r
  from public.schools sc
  left join public.school_subscriptions ss on ss.school_id = sc.id
  left join public.subscription_plans pl on pl.key = ss.plan_key
  left join public.profiles cb on cb.id = ss.changed_by
  where sc.id = p_school;
  return r;   -- null when the school does not exist
end $$;

-- ---------------------------------------------------------------------------
-- Audit feed: platform actions recorded in audit_logs ('platform.*') plus platform_audit_logs
-- ---------------------------------------------------------------------------
create or replace function public.platform_audit_feed(p_school uuid default null, p_limit int default 30, p_offset int default 0)
returns table (id text, created_at timestamptz, action text, school_id uuid, school_name text, actor_name text, metadata jsonb, total_count bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.platform_assert_admin();
  return query
  with feed as (
    select a.id::text as id, a.created_at, a.action, a.school_id, a.actor_user_id, a.metadata
    from public.audit_logs a where a.action like 'platform.%'
    union all
    select l.id::text, l.created_at, l.action, l.school_id, l.actor_user_id, l.metadata
    from public.platform_audit_logs l
  )
  select f.id, f.created_at, f.action, f.school_id, sc.name, p.full_name, f.metadata, count(*) over ()
  from feed f
  left join public.schools sc on sc.id = f.school_id
  left join public.profiles p on p.id = f.actor_user_id
  where p_school is null or f.school_id = p_school
  order by f.created_at desc, f.id
  limit least(greatest(coalesce(p_limit, 30), 1), 100) offset greatest(coalesce(p_offset, 0), 0);
end $$;

-- ---------------------------------------------------------------------------
-- Status change: the database decides, the UI only asks.
--   pending   -> active | closed
--   active    -> suspended | closed
--   suspended -> active | closed
--   closed    -> suspended        (restore; reactivate afterwards)
-- ---------------------------------------------------------------------------
create or replace function public.platform_transition_school(p_school uuid, p_target text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_from text;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  perform public.platform_assert_admin();
  if p_target not in ('active', 'suspended', 'closed') then
    raise exception 'Invalid target status' using errcode = '22023';
  end if;
  select status into v_from from public.schools where id = p_school for update;
  if not found then raise exception 'School not found' using errcode = 'P0002'; end if;
  if (v_from, p_target) not in (('pending', 'active'), ('pending', 'closed'), ('active', 'suspended'), ('active', 'closed'),
                                ('suspended', 'active'), ('suspended', 'closed'), ('closed', 'suspended')) then
    raise exception 'A % school cannot be changed to %. Refresh the page and try again.', v_from, p_target using errcode = '55000';
  end if;
  if p_target in ('suspended', 'closed') and char_length(v_reason) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  update public.schools set status = p_target where id = p_school;
  perform public.write_audit(p_school, 'platform.school_status_changed', 'schools', p_school::text,
    jsonb_build_object('from', v_from, 'to', p_target, 'reason', left(v_reason, 300)));
  return jsonb_build_object('from', v_from, 'to', p_target);
end $$;

-- ---------------------------------------------------------------------------
-- check_school_subscription(): the app calls it on every authenticated request
-- (src/lib/context.ts) but no earlier migration defined it. Created only when
-- missing, so a version that already exists on your database is NOT replaced.
-- Behaviour: an 'active' subscription more than 7 days past renews_on becomes
-- 'past_due'. It never suspends a school and never raises.
-- ---------------------------------------------------------------------------
do $do$
begin
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and p.proname = 'check_school_subscription') then
    execute $f$
      create function public.check_school_subscription(p_school uuid) returns text
      language plpgsql security definer set search_path = '' as $b$
      declare v text;
      begin
        update public.school_subscriptions
           set status = 'past_due', changed_at = now()
         where school_id = p_school and status = 'active' and renews_on is not null and renews_on < current_date - 7;
        select status into v from public.school_subscriptions where school_id = p_school;
        return coalesce(v, 'none');
      end $b$
    $f$;
  end if;
end $do$;

-- ---------------------------------------------------------------------------
-- Grants, indexes
-- ---------------------------------------------------------------------------
revoke all on function public.platform_assert_admin(), public.platform_overview(),
  public.platform_directory(text, text, text, text, text, text, int, int), public.platform_school_detail(uuid),
  public.platform_audit_feed(uuid, int, int), public.platform_transition_school(uuid, text, text),
  public.check_school_subscription(uuid) from public;
grant execute on function public.platform_assert_admin(), public.platform_overview(),
  public.platform_directory(text, text, text, text, text, text, int, int), public.platform_school_detail(uuid),
  public.platform_audit_feed(uuid, int, int), public.platform_transition_school(uuid, text, text),
  public.check_school_subscription(uuid) to authenticated;

create index if not exists schools_status_created_idx on public.schools (status, created_at desc);
create index if not exists audit_logs_platform_idx on public.audit_logs (created_at desc) where action like 'platform.%';
