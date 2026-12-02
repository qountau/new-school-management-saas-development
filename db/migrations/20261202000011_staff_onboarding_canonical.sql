-- Canonical staff onboarding: staff requests never grant parent access and
-- approval creates the membership/role model consumed by request context.

-- Every newly provisioned school needs a join code; the historical migration
-- populated only rows that existed at migration time.
alter table public.schools alter column invite_code
  set default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
update public.schools set invite_code=upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12))
where invite_code is null;
alter table public.schools alter column invite_code set not null;

-- Preserve pending requests created with the historical UI key.
update public.staff_registration_requests
set requested_role = 'school_admin'
where requested_role = 'administrator';

alter table public.staff_registration_requests
  drop constraint if exists staff_registration_requests_role_check;
alter table public.staff_registration_requests
  add constraint staff_registration_requests_role_check check (
    requested_role in ('headmaster','school_admin','academic_officer','teacher','accountant','receptionist')
  ) not valid;
alter table public.staff_registration_requests
  validate constraint staff_registration_requests_role_check;

-- The canonical permission is members.manage (not the historical users.manage).
drop policy if exists staff_reg_select_school on public.staff_registration_requests;
create policy staff_reg_select_school on public.staff_registration_requests
  for select to authenticated
  using (public.has_permission(school_id, 'members.manage'));

create or replace function public.request_staff_registration(
  p_invite_code text,
  p_full_name text,
  p_phone text,
  p_role text
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_school uuid;
  v_email text;
  v_request uuid;
  v_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := nullif(btrim(coalesce(p_phone, '')), '');
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_role not in ('headmaster','school_admin','academic_officer','teacher','accountant','receptionist') then
    raise exception 'Invalid staff role' using errcode = '22023';
  end if;
  if char_length(v_name) not between 2 and 160 then
    raise exception 'Full name must be 2 to 160 characters' using errcode = '22023';
  end if;
  if v_phone is not null and char_length(v_phone) > 32 then
    raise exception 'Phone number is too long' using errcode = '22023';
  end if;

  select id into v_school from public.schools
   where invite_code = upper(btrim(coalesce(p_invite_code, ''))) and status = 'active';
  if v_school is null then raise exception 'Invalid school code' using errcode = 'P0002'; end if;

  if exists (select 1 from public.school_memberships
             where school_id = v_school and user_id = v_user and status <> 'removed') then
    raise exception 'Already a member of this school' using errcode = '23514';
  end if;
  if exists (select 1 from public.staff_registration_requests
             where school_id = v_school and user_id = v_user and status = 'pending') then
    raise exception 'A join request is already pending' using errcode = '23505';
  end if;

  select email into v_email from auth.users where id = v_user;
  if v_email is null then raise exception 'Unknown user' using errcode = '28000'; end if;

  insert into public.staff_registration_requests
    (school_id,user_id,full_name,email,phone,requested_role)
  values (v_school,v_user,v_name,v_email,v_phone,p_role)
  returning id into v_request;

  perform public.write_audit(v_school,'staff_registration.requested','staff_registration_request',v_request::text,
    jsonb_build_object('requested_role',p_role));
  return v_request;
end $$;

create or replace function public.review_staff_registration(
  p_request_id uuid,
  p_approve boolean,
  p_reason text default null
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_request public.staff_registration_requests%rowtype;
  v_membership uuid;
  v_role uuid;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into v_request from public.staff_registration_requests
   where id = p_request_id and status = 'pending' for update;
  if not found then raise exception 'Request not found or already reviewed' using errcode = 'P0002'; end if;
  if not public.has_permission(v_request.school_id,'members.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  if not p_approve then
    if v_reason is null or char_length(v_reason) not between 3 and 300 then
      raise exception 'A rejection reason of 3 to 300 characters is required' using errcode = '22023';
    end if;
    update public.staff_registration_requests set status='rejected',reviewed_by=auth.uid(),reviewed_at=now(),rejection_reason=v_reason
     where id=v_request.id;
    perform public.write_audit(v_request.school_id,'staff_registration.rejected','staff_registration_request',v_request.id::text,
      jsonb_build_object('reason',v_reason));
    return;
  end if;

  select id into v_role from public.roles
   where school_id=v_request.school_id and key=v_request.requested_role;
  if v_role is null then raise exception 'Requested role is unavailable' using errcode = 'P0002'; end if;
  if not public.can_assign_role(v_request.school_id,v_role) then
    raise exception 'You are not allowed to assign this role' using errcode = '42501';
  end if;

  select id into v_membership from public.school_memberships
   where school_id=v_request.school_id and user_id=v_request.user_id for update;
  if v_membership is null then
    insert into public.school_memberships(school_id,user_id,status,created_by)
    values(v_request.school_id,v_request.user_id,'active',auth.uid()) returning id into v_membership;
  elsif (select status from public.school_memberships where id=v_membership)='removed' then
    update public.school_memberships set status='active' where id=v_membership;
  else
    raise exception 'User already has a school membership' using errcode = '23514';
  end if;

  insert into public.membership_roles(school_id,membership_id,role_id,assigned_by)
  values(v_request.school_id,v_membership,v_role,auth.uid()) on conflict do nothing;
  update public.staff_registration_requests set status='approved',reviewed_by=auth.uid(),reviewed_at=now(),rejection_reason=null
   where id=v_request.id;
  perform public.write_audit(v_request.school_id,'staff_registration.approved','staff_registration_request',v_request.id::text,
    jsonb_build_object('membership_id',v_membership,'role',v_request.requested_role));
  return;
end $$;

revoke all on function public.request_staff_registration(text,text,text,text) from public;
revoke all on function public.review_staff_registration(uuid,boolean,text) from public;
grant execute on function public.request_staff_registration(text,text,text,text) to authenticated;
grant execute on function public.review_staff_registration(uuid,boolean,text) to authenticated;
