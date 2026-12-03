-- Forward-only migration 67: tenant-authorized usage and atomic plan reservations.
create table public.school_plan_usage(
 school_id uuid primary key references public.schools(id) on delete cascade,
 active_students integer not null default 0 check(active_students>=0),
 active_staff integer not null default 0 check(active_staff>=0),
 updated_at timestamptz not null default now()
);
create table public.sms_monthly_usage(
 school_id uuid not null references public.schools(id) on delete cascade,
 usage_month date not null,
 reserved integer not null default 0 check(reserved>=0),
 updated_at timestamptz not null default now(),
 primary key(school_id,usage_month),
 check(usage_month=date_trunc('month',usage_month)::date)
);
alter table public.school_plan_usage enable row level security;
alter table public.sms_monthly_usage enable row level security;

insert into public.school_plan_usage(school_id,active_students,active_staff)
select s.id,
 (select count(*)::int from public.students st where st.school_id=s.id and st.status='active'),
 (select count(*)::int from public.employees e where e.school_id=s.id and e.status='active')
from public.schools s;
insert into public.sms_monthly_usage(school_id,usage_month,reserved)
select school_id,date_trunc('month',created_at)::date,count(*)::int from public.message_outbox
where channel='sms' and status in('queued','processing','accepted','sent','ambiguous')
group by school_id,date_trunc('month',created_at)::date;

create function public._plan_internal(p_school uuid)
returns public.subscription_plans language sql stable security definer set search_path='' as $$
 select p.* from public.subscription_plans p where p.is_active and p.key=coalesce(
  (select s.plan_key from public.school_subscriptions s where s.school_id=p_school and s.status='active'),'trial')
$$;
create function public._usage_counts_internal(p_school uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'students',coalesce((select active_students from public.school_plan_usage where school_id=p_school),0),
  'staff',coalesce((select active_staff from public.school_plan_usage where school_id=p_school),0),
  'sms',coalesce((select reserved from public.sms_monthly_usage where school_id=p_school and usage_month=date_trunc('month',current_date)::date),0)
 )
$$;

create or replace function public.my_plan(p_school uuid)
returns public.subscription_plans language plpgsql stable security definer set search_path='' as $$
begin
 if not(public.is_school_member(p_school) or public.is_platform_admin()) then raise exception 'Permission denied' using errcode='42501'; end if;
 return public._plan_internal(p_school);
end $$;
create or replace function public.usage_counts(p_school uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not(public.is_school_member(p_school) or public.is_platform_admin()) then raise exception 'Permission denied' using errcode='42501'; end if;
 return public._usage_counts_internal(p_school);
end $$;

create function public._adjust_capacity(p_school uuid,p_kind text,p_delta integer)
returns void language plpgsql security definer set search_path='' as $$
declare v_plan public.subscription_plans;v_ok uuid;
begin
 if p_delta=0 then return; end if;
 if p_delta<0 then
  if p_kind='students' then update public.school_plan_usage set active_students=greatest(active_students+p_delta,0),updated_at=now() where school_id=p_school;
  elsif p_kind='staff' then update public.school_plan_usage set active_staff=greatest(active_staff+p_delta,0),updated_at=now() where school_id=p_school;
  else raise exception 'Invalid capacity kind' using errcode='22023'; end if;
  return;
 end if;
 v_plan:=public._plan_internal(p_school);
 if p_kind='students' then
  insert into public.school_plan_usage(school_id,active_students) values(p_school,p_delta)
  on conflict(school_id) do update set active_students=public.school_plan_usage.active_students+p_delta,updated_at=now()
  where public.school_plan_usage.active_students+p_delta<=v_plan.max_students returning school_id into v_ok;
 elsif p_kind='staff' then
  insert into public.school_plan_usage(school_id,active_staff) values(p_school,p_delta)
  on conflict(school_id) do update set active_staff=public.school_plan_usage.active_staff+p_delta,updated_at=now()
  where public.school_plan_usage.active_staff+p_delta<=v_plan.max_staff returning school_id into v_ok;
 else raise exception 'Invalid capacity kind' using errcode='22023'; end if;
 if v_ok is null then raise exception 'Plan capacity limit reached' using errcode='54000'; end if;
end $$;

create function public._adjust_sms_reservation(p_school uuid,p_month date,p_delta integer)
returns void language plpgsql security definer set search_path='' as $$
declare v_plan public.subscription_plans;v_ok uuid;
begin
 if p_delta=0 then return; end if;
 if p_delta<0 then
  update public.sms_monthly_usage set reserved=greatest(reserved+p_delta,0),updated_at=now() where school_id=p_school and usage_month=p_month;
  return;
 end if;
 v_plan:=public._plan_internal(p_school);
 insert into public.sms_monthly_usage(school_id,usage_month,reserved) select p_school,p_month,p_delta where p_delta<=v_plan.max_sms_per_month
 on conflict(school_id,usage_month) do update set reserved=public.sms_monthly_usage.reserved+p_delta,updated_at=now()
 where public.sms_monthly_usage.reserved+p_delta<=v_plan.max_sms_per_month returning school_id into v_ok;
 if v_ok is null then raise exception 'Monthly message limit reached' using errcode='54000'; end if;
end $$;

create or replace function public.guard_student_limit() returns trigger language plpgsql security definer set search_path='' as $$
declare old_counted boolean:=false;new_counted boolean:=false;
begin
 if tg_op<>'INSERT' then old_counted:=old.status='active';end if;if tg_op<>'DELETE' then new_counted:=new.status='active';end if;
 if old_counted and (not new_counted or old.school_id<>new.school_id) then perform public._adjust_capacity(old.school_id,'students',-1);end if;
 if new_counted and (not old_counted or old.school_id<>new.school_id) then perform public._adjust_capacity(new.school_id,'students',1);end if;
 if tg_op='DELETE' then return old;end if;return new;
end $$;
create or replace function public.guard_staff_limit() returns trigger language plpgsql security definer set search_path='' as $$
declare old_counted boolean:=false;new_counted boolean:=false;
begin
 if tg_op<>'INSERT' then old_counted:=old.status='active';end if;if tg_op<>'DELETE' then new_counted:=new.status='active';end if;
 if old_counted and (not new_counted or old.school_id<>new.school_id) then perform public._adjust_capacity(old.school_id,'staff',-1);end if;
 if new_counted and (not old_counted or old.school_id<>new.school_id) then perform public._adjust_capacity(new.school_id,'staff',1);end if;
 if tg_op='DELETE' then return old;end if;return new;
end $$;
create or replace function public.guard_sms_limit() returns trigger language plpgsql security definer set search_path='' as $$
declare old_counted boolean:=false;new_counted boolean:=false;old_month date;new_month date;
begin
 if tg_op<>'INSERT' then old_counted:=old.channel='sms' and old.status in('queued','processing','accepted','sent','ambiguous');end if;
 if tg_op<>'DELETE' then new_counted:=new.channel='sms' and new.status in('queued','processing','accepted','sent','ambiguous');end if;
 if tg_op<>'INSERT' then old_month:=date_trunc('month',old.created_at)::date;end if;
 if tg_op<>'DELETE' then new_month:=date_trunc('month',new.created_at)::date;end if;
 if old_counted and (not new_counted or old.school_id<>new.school_id or old_month<>new_month) then perform public._adjust_sms_reservation(old.school_id,old_month,-1);end if;
 if new_counted and (not old_counted or old.school_id<>new.school_id or old_month<>new_month) then perform public._adjust_sms_reservation(new.school_id,new_month,1);end if;
 if tg_op='DELETE' then return old;end if;return new;
end $$;

drop trigger students_plan_limit on public.students;
create trigger students_plan_limit before insert or update or delete on public.students for each row execute function public.guard_student_limit();
drop trigger employees_plan_limit on public.employees;
create trigger employees_plan_limit before insert or update or delete on public.employees for each row execute function public.guard_staff_limit();
drop trigger message_outbox_plan_limit on public.message_outbox;
create trigger message_outbox_plan_limit before insert or update or delete on public.message_outbox for each row execute function public.guard_sms_limit();

create or replace function public.assert_student_limit(p_school uuid) returns void language plpgsql security definer set search_path='' as $$
declare v_plan public.subscription_plans;begin v_plan:=public._plan_internal(p_school);if (public._usage_counts_internal(p_school)->>'students')::int>=v_plan.max_students then raise exception 'Student limit reached for the % plan',v_plan.name using errcode='54000';end if;end $$;
create or replace function public.assert_staff_limit(p_school uuid) returns void language plpgsql security definer set search_path='' as $$
declare v_plan public.subscription_plans;begin v_plan:=public._plan_internal(p_school);if (public._usage_counts_internal(p_school)->>'staff')::int>=v_plan.max_staff then raise exception 'Staff limit reached for the % plan',v_plan.name using errcode='54000';end if;end $$;
create or replace function public.assert_sms_limit(p_school uuid) returns void language plpgsql security definer set search_path='' as $$
declare v_plan public.subscription_plans;begin v_plan:=public._plan_internal(p_school);if (public._usage_counts_internal(p_school)->>'sms')::int>=v_plan.max_sms_per_month then raise exception 'Monthly message limit reached for the % plan',v_plan.name using errcode='54000';end if;end $$;

revoke all on table public.school_plan_usage,public.sms_monthly_usage from public,anon,authenticated;
revoke all on function public._plan_internal(uuid),public._usage_counts_internal(uuid),public._adjust_capacity(uuid,text,integer),public._adjust_sms_reservation(uuid,date,integer) from public,anon,authenticated;
revoke all on function public.assert_student_limit(uuid),public.assert_staff_limit(uuid),public.assert_sms_limit(uuid) from public,anon,authenticated;
revoke all on function public.my_plan(uuid),public.usage_counts(uuid) from public,anon;
grant execute on function public.my_plan(uuid),public.usage_counts(uuid) to authenticated;
