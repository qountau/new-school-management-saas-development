-- Staff self-registration with owner approval.
-- Adds: schools.invite_code, staff_registration_requests table,
--       request_staff_registration() + review_staff_registration() (SECURITY DEFINER).

begin;

-- 1) Invite code on schools ------------------------------------------------
alter table public.schools
  add column if not exists invite_code text;

update public.schools
   set invite_code = upper(substr(replace(id::text, '-', ''), 1, 8))
 where invite_code is null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'schools_invite_code_key') then
    alter table public.schools add constraint schools_invite_code_key unique (invite_code);
  end if;
end $$;

-- 2) Pending registration requests ----------------------------------------
create table if not exists public.staff_registration_requests (
  id                uuid primary key default gen_random_uuid(),
  school_id         uuid not null references public.schools(id) on delete cascade,
  user_id           uuid not null,
  full_name         text not null,
  email             text not null,
  phone             text,
  requested_role    text not null,
  status            text not null default 'pending'
                    check (status in ('pending','approved','rejected','cancelled')),
  reviewed_by       uuid,
  reviewed_at       timestamptz,
  rejection_reason  text,
  created_at        timestamptz not null default now()
);

create index if not exists staff_reg_school_status_idx
  on public.staff_registration_requests (school_id, status, created_at desc);

create unique index if not exists staff_reg_one_pending_idx
  on public.staff_registration_requests (school_id, user_id)
  where status = 'pending';

-- 3) RLS: reads only; writes must go through the SECURITY DEFINER functions
alter table public.staff_registration_requests enable row level security;

drop policy if exists staff_reg_select_own on public.staff_registration_requests;
create policy staff_reg_select_own on public.staff_registration_requests
  for select to authenticated
  using (user_id = auth.uid());

drop policy if exists staff_reg_select_school on public.staff_registration_requests;
create policy staff_reg_select_school on public.staff_registration_requests
  for select to authenticated
  using (
    exists (select 1 from unnest(public.my_permissions(staff_registration_requests.school_id)) p
             where p = 'users.manage')
  );

-- 4) Submit a request ------------------------------------------------------
create or replace function public.request_staff_registration(
  p_invite_code text,
  p_full_name   text,
  p_phone       text,
  p_role        text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_school_id uuid;
  v_email     text;
  v_id        uuid;
  v_allowed   text[] := array['headmaster','administrator','academic_officer','teacher','accountant','receptionist'];
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  if p_role is null or not (p_role = any(v_allowed)) then
    raise exception 'role not allowed for self-registration: %', p_role;
  end if;

  select id into v_school_id
    from public.schools
   where upper(invite_code) = upper(trim(p_invite_code));
  if v_school_id is null then raise exception 'invalid school code'; end if;

  if exists (select 1 from public.school_members
              where school_id = v_school_id and user_id = auth.uid()) then
    raise exception 'already a member of this school';
  end if;

  select email into v_email from auth.users where id = auth.uid();

  insert into public.staff_registration_requests
    (school_id, user_id, full_name, email, phone, requested_role)
  values (v_school_id, auth.uid(), trim(p_full_name),
          coalesce(v_email, ''), nullif(trim(p_phone), ''), p_role)
  returning id into v_id;

  return v_id;
end $$;

grant execute on function public.request_staff_registration(text,text,text,text) to authenticated;

-- 5) Approve or reject -----------------------------------------------------
create or replace function public.review_staff_registration(
  p_request_id uuid,
  p_approve    boolean,
  p_reason     text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  select * into r from public.staff_registration_requests
   where id = p_request_id and status = 'pending' for update;
  if not found then raise exception 'request not found or already reviewed'; end if;

  if not exists (select 1 from unnest(public.my_permissions(r.school_id)) p where p = 'users.manage') then
    raise exception 'not authorised to review staff registration requests';
  end if;

  if p_approve then
    insert into public.school_members (school_id, user_id, role, status)
    values (r.school_id, r.user_id, r.requested_role, 'active')
    on conflict do nothing;

    update public.staff_registration_requests
       set status = 'approved', reviewed_by = auth.uid(), reviewed_at = now()
     where id = r.id;
  else
    update public.staff_registration_requests
       set status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now(),
           rejection_reason = p_reason
     where id = r.id;
  end if;
end $$;

grant execute on function public.review_staff_registration(uuid,boolean,text) to authenticated;

commit;