-- ============================================================================
-- Section 3 — finding S3-01: "expired" was never persisted.
--
-- claim_guardian_invitation() did this on a lapsed invitation:
--
--     if v_inv.expires_at <= now() then
--       update public.guardian_invitations set status = 'expired' where id = v_inv.id;
--       raise exception 'This invitation has expired' ...
--
-- The UPDATE runs inside the same transaction as the RAISE, so it is rolled back
-- every single time: the row stays 'pending' forever. Measured on a fresh
-- database: after the claim attempt the status was still 'pending'. Nothing else
-- in the codebase writes 'expired' (no cron, no reaper), so the only durable
-- trace of a lapsed invitation was its expires_at date.
--
-- Security impact: none. The refusal itself is correct and durable — expires_at
-- is what authorises a claim, and the function checks it before doing anything.
-- The impact is bookkeeping: a staff screen that reads status would have shown
-- stale-looking pending invites, and "expired" was a status the system could
-- never actually produce.
--
-- Fix: a reaper that is a transaction of its own, so the write commits. It is
-- scoped to schools where the caller holds guardians.manage — a SECURITY DEFINER
-- function that swept every school would be a cross-tenant write. It is
-- idempotent and returns how many rows it moved.
--
-- Called from the claim path's *error* branch? No — an exception always rolls
-- back. Callers that need the list refreshed run this first (the guardian
-- invitation UI does), and it is safe to run on a schedule.
-- ============================================================================

create or replace function public.expire_lapsed_guardian_invitations()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  update public.guardian_invitations gi
     set status = 'expired'
   where gi.status = 'pending'
     and gi.expires_at <= now()
     and public.has_permission(gi.school_id, 'guardians.manage');
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.expire_lapsed_guardian_invitations() from public, anon;
grant execute on function public.expire_lapsed_guardian_invitations() to authenticated;

-- Restate the claim function so its comment matches reality: the refusal is
-- authoritative and the reaper is what makes the status durable.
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
  -- The expiry check is the authorisation. A status write here would be rolled
  -- back by the RAISE below (S3-01), so it is not attempted; the row is expired
  -- by expire_lapsed_guardian_invitations() instead.
  if v_inv.expires_at <= now() then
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

  select user_id into v_guardian_owner from public.guardians
   where school_id = v_inv.school_id and id = v_inv.guardian_id;
  if v_guardian_owner is not null and v_guardian_owner <> v_uid then
    raise exception 'This guardian record is already linked to another account' using errcode = '54000';
  end if;

  update public.guardians set user_id = v_uid
   where school_id = v_inv.school_id and id = v_inv.guardian_id;

  update public.student_guardians set active = true
   where school_id = v_inv.school_id and student_id = v_inv.student_id and guardian_id = v_inv.guardian_id;

  if v_membership is null then
    insert into public.school_memberships (school_id, user_id, status, created_by)
    values (v_inv.school_id, v_uid, 'active', v_uid) returning id into v_membership;
  elsif v_status <> 'active' then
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
