-- ============================================================================
-- Section 1 / cycle R4 — finding S1-018
--
-- Two ways to gain (or regain) a school membership nobody granted:
--
-- (a) link_portal_account(p_school, p_kind, p_record, p_email) attaches an
--     EXISTING auth.users row to a guardian/student record using an e-mail
--     address the CALLER types. No consent from the account owner, no token, no
--     proof the address belongs to the person whose child it is.
--     Proven before the fix: an owner linked 'stranger@…' to a guardian record
--     (link_ok true, guardians.user_id = stranger) and the stranger then read the
--     child: select count(*) from public.students where id=<child>  ->  1.
--     docs/IMPROVEMENTS-2026-11-29.md:13 already claims "the old
--     link_portal_account() email-linking path is gone" — it was not.
--
-- (b) claim_guardian_invitation() re-activated ANY non-active membership:
--       update school_memberships set status = 'active' where id = … and status <> 'active'
--     so a SUSPENDED or REMOVED staff member (accountant, teacher) holding a
--     guardian link could mint a guardian invitation, claim it, and switch their
--     staff membership back to active — regaining every staff permission.
--     Proven before the fix: accountant suspended -> my_role_keys '{}' ,
--     my_permissions '{}' ; claim -> membership 'active',
--     roles [accountant, parent], permissions [finance.*, students.view…] .
--
-- Fix (a): a typed address always needs a claimed portal invitation. Being a
-- member of the school is not consent — staff are members too, which is exactly
-- the hole. Fix (b): a claim can never revive a STAFF membership; a lapsed
-- portal-only membership (parent/student) is restored by the school's own
-- invitation.
-- ============================================================================

create or replace function public.link_portal_account(p_school uuid, p_kind text, p_record uuid, p_email text)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_target uuid;
  v_role uuid;
  v_membership uuid;
  v_status text;
  v_role_key text := case p_kind when 'guardian' then 'parent' else 'student' end;
begin
  if p_kind not in ('guardian', 'student') then raise exception 'Invalid kind' using errcode = '22023'; end if;
  if not public.has_permission(p_school, 'members.manage')
     or not public.has_permission(p_school, case p_kind when 'guardian' then 'guardians.manage' else 'students.update' end) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind = 'student' and not exists (select 1 from public.school_settings where school_id = p_school and student_portal_enabled) then
    raise exception 'The student portal is not enabled for this school' using errcode = '55000';
  end if;

  select id into v_target from auth.users where lower(email) = lower(btrim(p_email));
  if v_target is null then
    raise exception 'No account exists for that email. Ask the person to create an account first.' using errcode = 'P0002';
  end if;

  -- CONSENT GATE: a typed address is never proof of identity.
  if v_target <> auth.uid() then
    if not exists (
      select 1 from public.guardian_invitations gi
      where gi.school_id = p_school and gi.claimed_by = v_target and gi.status = 'claimed'
    ) then
      raise exception 'That account has not claimed a portal invitation for this school. Issue an invitation and let the account holder claim it.'
        using errcode = '42501',
              hint = 'Staff cannot attach an account to a guardian or student record by typing its address.';
    end if;
  end if;

  if p_kind = 'guardian' then
    update public.guardians set user_id = v_target where school_id = p_school and id = p_record;
  else
    update public.students set user_id = v_target where school_id = p_school and id = p_record;
  end if;
  if not found then raise exception 'Record not found' using errcode = 'P0002'; end if;

  select id, status into v_membership, v_status
    from public.school_memberships where school_id = p_school and user_id = v_target;
  if v_membership is null then
    insert into public.school_memberships (school_id, user_id, status, created_by)
    values (p_school, v_target, 'active', auth.uid()) returning id into v_membership;
  elsif v_status <> 'active' then
    -- Never quietly lift a suspension/removal the school applied.
    raise exception 'That account''s membership is not active. Restore it from the members screen first.'
      using errcode = '55000';
  end if;

  select id into v_role from public.roles where school_id = p_school and key = v_role_key;
  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by)
  values (p_school, v_membership, v_role, auth.uid()) on conflict do nothing;
  perform public.write_audit(p_school, 'portal.account_linked', p_kind, p_record::text, '{}'::jsonb);
end $function$;

create or replace function public.claim_guardian_invitation(p_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_inv public.guardian_invitations%rowtype;
  v_membership uuid;
  v_status text;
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

  select m.id, m.status into v_membership, v_status
    from public.school_memberships m
   where m.school_id = v_inv.school_id and m.user_id = v_uid;

  -- A guardian claim may never revive a STAFF membership: that would hand back
  -- every staff permission the school had suspended or removed.
  if v_membership is not null and v_status <> 'active' then
    if exists (
      select 1 from public.membership_roles mr
      join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
      where mr.membership_id = v_membership and r.key not in ('parent', 'student')
    ) then
      raise exception 'A suspended staff account cannot restore itself with a guardian invitation. Ask the school to restore your access.'
        using errcode = '42501';
    end if;
  end if;

  -- The guardian record must not already be claimed by a DIFFERENT login.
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

  if v_membership is null then
    insert into public.school_memberships (school_id, user_id, status, created_by)
    values (v_inv.school_id, v_uid, 'active', v_uid) returning id into v_membership;
  elsif v_status <> 'active' then
    -- Portal-only membership (parent/student roles only): the claimed invitation
    -- is the school's own authorisation to reactivate it. Staff never reach here.
    update public.school_memberships set status = 'active' where id = v_membership;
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
end $function$;
