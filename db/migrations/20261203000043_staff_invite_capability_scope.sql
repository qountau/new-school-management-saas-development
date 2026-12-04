-- ============================================================================
-- Cycle R8 — the staff invite code is a capability, so it must not live on a
-- table every member can read, and it must not be able to reserve an
-- administrative role.
--
-- S1-024 (High). `public.schools` carried `invite_code`, which
-- `request_staff_registration(p_invite_code, …)` treats as its **only**
-- credential — possession of the code is the whole authentication for asking to
-- join a school's staff. The table is protected by one row-level policy,
-- `schools_select_member`, with `using (public.is_school_member(id))`, and RLS is
-- row-level only: it cannot hide a column. Every member therefore saw the
-- capability, down to a permission-free parent account:
--
--     -- observed, as a `parent`-only member of the school:
--     select invite_code from public.schools where id = <own school>;
--     --> 1 row, '71D0670BDB0D'
--
-- The application's own settings page tells the operator the opposite — "Share
-- this code only with staff who should request access" — and the code cannot be
-- rotated: there is no rotation function and no rotation UI. A guardian whose
-- link was later revoked, a suspended employee, or any compromised parent
-- account therefore holds a working staff-join credential for the life of the
-- school.
--
-- S1-025 (High). `request_staff_registration()` validated the code and then let
-- the applicant choose *any* role in
-- ('headmaster','school_admin','academic_officer','teacher','accountant',
-- 'receptionist'). A request carrying `headmaster`, once approved by an owner who
-- saw a familiar-looking staff name, produced an active membership with 23
-- permissions — `members.manage`, `staff.manage`, `finance.approve_refund`,
-- `results.approve`, `students.archive`. Possession of a shared, unrotatable code
-- must not be able to reserve school administration; that requires a deliberate
-- administrative grant.
--
-- Fix:
--   1. The capability moves out of `public.schools` into
--      `public.school_staff_invite_codes`, which has RLS enabled, no
--      authenticated SELECT grant at all, and is reachable only through two
--      SECURITY DEFINER helpers — `my_school_invite_code()` (requires
--      `settings.manage`) and `rotate_school_invite_code()`. Business code keeps
--      reading `public.schools` normally, so no DAL query loses its table-level
--      SELECT privilege (which the static RLS audit enforces).
--   2. `request_staff_registration()` refuses `headmaster`/`school_admin`
--      (42501). Those roles are granted through `add_school_member()` by an actor
--      who holds `members.manage`, which is already audited.
-- ============================================================================

-- ------------------------------- 1. move the capability off the member-visible row
create table public.school_staff_invite_codes (
  school_id  uuid primary key references public.schools(id) on delete cascade,
  code       text not null check (code = upper(code) and char_length(code) between 8 and 64),
  created_at timestamptz not null default now(),
  rotated_at timestamptz,
  constraint school_staff_invite_codes_code_key unique (code)
);
alter table public.school_staff_invite_codes enable row level security;
alter table public.school_staff_invite_codes force row level security;
-- No policy and no grant: only SECURITY DEFINER helpers read this table. The
-- absence of an authenticated SELECT grant is the point — it is asserted in
-- tests/db/section1-cycle-r8.test.mjs and by the RLS gates.
revoke all on table public.school_staff_invite_codes from public, anon, authenticated;

insert into public.school_staff_invite_codes (school_id, code)
  select id, invite_code from public.schools where invite_code is not null
  on conflict (school_id) do nothing;

alter table public.schools drop column invite_code;
-- The retired unique constraint goes with the column; nothing else referenced it.

-- Every school-creation path (platform_create_school, register_school, and any
-- future one) must mint a code, so it is attached to the row itself rather than
-- duplicated in each RPC.
create or replace function public.issue_school_invite_code()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.school_staff_invite_codes (school_id, code)
    values (new.id, upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)))
  on conflict (school_id) do nothing;
  return new;
end $$;
revoke all on function public.issue_school_invite_code() from public, anon, authenticated;
drop trigger if exists issue_school_invite_code on public.schools;
create trigger issue_school_invite_code after insert on public.schools
  for each row execute function public.issue_school_invite_code();

comment on table public.school_staff_invite_codes is
  'Cycle R8 (S1-024): staff-join capability. No authenticated grant; read via my_school_invite_code(), rotate via rotate_school_invite_code().';

create or replace function public.my_school_invite_code(p_school uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_code text;
begin
  if not public.has_permission(p_school, 'settings.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select code into v_code from public.school_staff_invite_codes c
   join public.schools s on s.id = c.school_id
   where c.school_id = p_school and s.status = 'active';
  return v_code;
end $$;
revoke all on function public.my_school_invite_code(uuid) from public, anon;
grant execute on function public.my_school_invite_code(uuid) to authenticated;

-- Rotation exists because a code that has been shared with staff is a secret
-- that leaks by design; until now there was no way to invalidate one.
create or replace function public.rotate_school_invite_code(p_school uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_code text;
begin
  if not public.has_permission(p_school, 'settings.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  insert into public.school_staff_invite_codes (school_id, code, rotated_at)
    values (p_school, v_code, now())
  on conflict (school_id) do update set code = excluded.code, rotated_at = now();
  perform public.write_audit(p_school, 'school.invite_code.rotated', 'school', p_school::text, '{}'::jsonb);
  return v_code;
end $$;
revoke all on function public.rotate_school_invite_code(uuid) from public, anon;
grant execute on function public.rotate_school_invite_code(uuid) to authenticated;

-- ------------------------------------------- 2. no self-served administrative role
create or replace function public.request_staff_registration(
  p_invite_code text, p_full_name text, p_phone text, p_role text
) returns uuid language plpgsql security definer set search_path = '' as $$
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
  -- An administrative role is a grant, never a request. Possession of a shared
  -- invite code cannot reserve it; add_school_member() — called by an actor who
  -- holds members.manage, and audited — is the only way in.
  if p_role in ('headmaster', 'school_admin') then
    raise exception 'A school administrator role must be granted by an existing administrator'
      using errcode = '42501';
  end if;
  if char_length(v_name) not between 2 and 160 then
    raise exception 'Full name must be 2 to 160 characters' using errcode = '22023';
  end if;
  if v_phone is not null and char_length(v_phone) > 32 then
    raise exception 'Phone number is too long' using errcode = '22023';
  end if;

  select c.school_id into v_school
    from public.school_staff_invite_codes c
    join public.schools s on s.id = c.school_id
   where c.code = upper(btrim(coalesce(p_invite_code, ''))) and s.status = 'active';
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
revoke all on function public.request_staff_registration(text,text,text,text) from public, anon;
grant execute on function public.request_staff_registration(text,text,text,text) to authenticated;

comment on function public.my_school_invite_code(uuid) is
  'Cycle R8: returns the staff invite code only to callers holding settings.manage.';
comment on function public.rotate_school_invite_code(uuid) is
  'Cycle R8: invalidates and reissues the staff invite code; the only way to revoke a leaked code.';
comment on function public.request_staff_registration(text,text,text,text) is
  'Cycle R8: headmaster/school_admin cannot be self-requested; they are granted via add_school_member().';
