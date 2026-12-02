-- ============================================================================
-- Guardian invitation flow (parent portal).
-- A single-use, hashed-at-rest token tied to ONE student–guardian link.
-- Staff generate it and hand it over (until SMS works); the parent claims it
-- directly after sign-in/registration — no staff approval step. Revoking a
-- link flips student_guardians.active to false, and is_guardian_of() (the
-- choke point every parent-read policy flows through) then returns false for
-- that child everywhere: students, finance, attendance, exams, documents.
-- ============================================================================

-- ---------------------------------------------------------- the link switch
alter table public.student_guardians
  add column if not exists active boolean not null default true;

create index if not exists student_guardians_active_idx
  on public.student_guardians (school_id, student_id) where active;

-- ------------------------------------------------- parent-read choke points
create or replace function public.is_guardian_of(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_school_member(p_school) and exists (
    select 1
    from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
    where sg.school_id = p_school and sg.student_id = p_student and g.user_id = auth.uid()
      and sg.active
  );
$$;
create or replace function public.my_guardian_student_ids(p_school uuid)
returns uuid[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(sg.student_id), '{}')
  from public.student_guardians sg
  join public.guardians g on g.id = sg.guardian_id and g.school_id = sg.school_id
  where public.is_school_member(p_school) and sg.school_id = p_school and g.user_id = auth.uid()
    and sg.active;
$$;
-- grants unchanged (they were granted in 20260101000005) — re-assert for safety
grant execute on function public.is_guardian_of(uuid, uuid), public.my_guardian_student_ids(uuid) to authenticated;

-- ------------------------------------------------------------ the invites
create table if not exists public.guardian_invitations (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  student_id uuid not null,
  guardian_id uuid not null,
  -- sha256 hex of the raw token; the raw token is shown to staff exactly once
  -- and is never stored, so a database leak cannot be replayed.
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  status text not null default 'pending' check (status in ('pending', 'claimed', 'revoked', 'expired')),
  created_by uuid not null default auth.uid() references auth.users (id) on delete set null,
  expires_at timestamptz not null default now() + interval '14 days',
  claimed_by uuid references auth.users (id) on delete set null,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (school_id, student_id) references public.students (school_id, id) on delete cascade,
  foreign key (school_id, guardian_id) references public.guardians (school_id, id) on delete cascade,
  unique (school_id, id)
);
create index if not exists guardian_invitations_link_idx on public.guardian_invitations (school_id, student_id, guardian_id);
create index if not exists guardian_invitations_pending_idx on public.guardian_invitations (school_id, expires_at) where status = 'pending';

alter table public.guardian_invitations enable row level security;
-- Staff with guardians.manage can SEE which invitations exist (never the token).
create policy guardian_invitations_select on public.guardian_invitations for select to authenticated
  using (public.has_permission(school_id, 'guardians.manage'));
-- No direct insert/update/delete: everything flows through the functions below.
grant select on public.guardian_invitations to authenticated;

-- Tokens are generated and hashed in the application (SHA-256, 192 bits of
-- entropy); the database stores ONLY the hash. Not even this function ever
-- sees the raw token, so a database dump cannot be replayed. Any previously
-- pending invitation for the same link is revoked, so at most one live token
-- exists per link at a time.
create or replace function public.create_guardian_invitation(
  p_guardian uuid, p_student uuid, p_token_hash text, p_days_valid int default 14
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
  v_id uuid;
  v_days int := least(greatest(coalesce(p_days_valid, 14), 1), 90);
begin
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid token hash' using errcode = '22023';
  end if;
  select school_id into v_school from public.student_guardians
   where student_id = p_student and guardian_id = p_guardian;
  if v_school is null then raise exception 'Guardian is not linked to that student' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'guardians.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  -- one live token per link: supersede older pending invitations
  update public.guardian_invitations set status = 'revoked'
   where school_id = v_school and student_id = p_student and guardian_id = p_guardian and status = 'pending';

  insert into public.guardian_invitations
    (school_id, student_id, guardian_id, token_hash, expires_at, created_by)
  values
    (v_school, p_student, p_guardian, p_token_hash, now() + make_interval(days => v_days), auth.uid())
  returning id into v_id;

  perform public.write_audit(v_school, 'guardian_invitation.created', 'guardian', p_guardian::text,
                             jsonb_build_object('student_id', p_student, 'valid_days', v_days));
  return v_id;
end $$;

-- The parent claims the invitation. Requires a signed-in account (they can
-- register first). No staff approval step. Single-use.
create or replace function public.claim_guardian_invitation(p_token_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_inv public.guardian_invitations%rowtype;
  v_membership uuid;
  v_role uuid;
  v_guardian_owner uuid;
begin
  if v_uid is null then raise exception 'Sign in first' using errcode = '28000'; end if;
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid invitation code' using errcode = '22023';
  end if;

  select * into v_inv from public.guardian_invitations
   where token_hash = p_token_hash for update;
  if not found then raise exception 'Invitation not found' using errcode = 'P0002'; end if;
  if v_inv.status = 'claimed' then
    raise exception 'This invitation was already used' using errcode = '23514';
  end if;
  if v_inv.status in ('revoked', 'expired') then
    raise exception 'This invitation is no longer valid' using errcode = '23514';
  end if;
  if v_inv.expires_at <= now() then
    update public.guardian_invitations set status = 'expired' where id = v_inv.id;
    raise exception 'This invitation has expired' using errcode = '23514';
  end if;

  -- The guardian record must still be linked to this student and not already
  -- claimed by a DIFFERENT login.
  select user_id into v_guardian_owner from public.guardians
   where school_id = v_inv.school_id and id = v_inv.guardian_id;
  if v_guardian_owner is not null and v_guardian_owner <> v_uid then
    raise exception 'This guardian record is already linked to another account' using errcode = '54000';
  end if;

  update public.guardians set user_id = v_uid
   where school_id = v_inv.school_id and id = v_inv.guardian_id;

  -- re-activate the link (a revoked link is restored by claiming a fresh invite)
  update public.student_guardians set active = true
   where school_id = v_inv.school_id and student_id = v_inv.student_id and guardian_id = v_inv.guardian_id;

  select id into v_membership from public.school_memberships
   where school_id = v_inv.school_id and user_id = v_uid;
  if v_membership is null then
    insert into public.school_memberships (school_id, user_id, status, created_by)
    values (v_inv.school_id, v_uid, 'active', v_uid) returning id into v_membership;
  else
    update public.school_memberships set status = 'active' where id = v_membership and status <> 'active';
  end if;

  select id into v_role from public.roles where school_id = v_inv.school_id and key = 'parent';
  if v_role is not null then
    insert into public.membership_roles (school_id, membership_id, role_id, assigned_by)
    values (v_inv.school_id, v_membership, v_role, v_uid) on conflict do nothing;
  end if;

  update public.guardian_invitations
     set status = 'claimed', claimed_by = v_uid, claimed_at = now()
   where id = v_inv.id;

  perform public.write_audit(v_inv.school_id, 'guardian_invitation.claimed', 'guardian', v_inv.guardian_id::text,
                             jsonb_build_object('student_id', v_inv.student_id));

  return jsonb_build_object('school_id', v_inv.school_id, 'student_id', v_inv.student_id, 'guardian_id', v_inv.guardian_id);
end $$;

-- Staff revoke a pending invitation (e.g. handed to the wrong person).
create or replace function public.revoke_guardian_invitation(p_invitation uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  select school_id into v_school from public.guardian_invitations where id = p_invitation;
  if v_school is null then raise exception 'Invitation not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'guardians.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.guardian_invitations set status = 'revoked'
   where id = p_invitation and status = 'pending';
  if not found then raise exception 'Only a pending invitation can be revoked' using errcode = '23514'; end if;
  perform public.write_audit(v_school, 'guardian_invitation.revoked', 'invitation', p_invitation::text, '{}'::jsonb);
end $$;

-- Staff revoke/restore the parent-portal access itself (independent of
-- invitations: revoking access kills every current and FUTURE RLS visibility
-- for that child until staff re-activate).
create or replace function public.set_student_guardian_active(
  p_student uuid, p_guardian uuid, p_active boolean
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  if p_active is null then raise exception 'active must be true or false' using errcode = '22023'; end if;
  select school_id into v_school from public.student_guardians
   where student_id = p_student and guardian_id = p_guardian;
  if v_school is null then raise exception 'Guardian link not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'guardians.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.student_guardians set active = p_active
   where school_id = v_school and student_id = p_student and guardian_id = p_guardian;
  perform public.write_audit(v_school, case when p_active then 'guardian_link.activated' else 'guardian_link.revoked' end,
                             'guardian', p_guardian::text, jsonb_build_object('student_id', p_student));
end $$;

revoke all on function public.create_guardian_invitation(uuid, uuid, text, integer) from public;
revoke all on function public.claim_guardian_invitation(text) from public;
revoke all on function public.revoke_guardian_invitation(uuid) from public;
revoke all on function public.set_student_guardian_active(uuid, uuid, boolean) from public;
grant execute on function public.create_guardian_invitation(uuid, uuid, text, integer) to authenticated;
grant execute on function public.claim_guardian_invitation(text) to authenticated;
grant execute on function public.revoke_guardian_invitation(uuid) to authenticated;
grant execute on function public.set_student_guardian_active(uuid, uuid, boolean) to authenticated;
