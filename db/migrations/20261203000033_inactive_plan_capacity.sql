-- Forward-only migration 77: a school whose plan is no longer active must not
-- gain capacity merely because it never had a school_plan_usage row. Resolve
-- capacity through the same guarded plan lookup used everywhere else instead of
-- falling back silently to an unrelated plan.
create or replace function public._adjust_capacity(p_school uuid,p_kind text,p_delta integer)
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
 begin
  v_plan:=public._plan_internal(p_school);
 exception when no_data_found or too_many_rows then
  raise exception 'Plan capacity limit reached' using errcode='54000';
 end;
 if v_plan.key is null then raise exception 'Plan capacity limit reached' using errcode='54000'; end if;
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
revoke all on function public._adjust_capacity(uuid,text,integer) from public,anon,authenticated;
