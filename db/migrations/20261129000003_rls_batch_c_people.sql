-- ============================================================================
-- Batch C (docs/SECURITY-ROLLOUT.md) — students, guardians, members.
-- Narrow SECURITY DEFINER functions replace raw application SQL. Each function
-- re-checks permission against the ROW's school (never the caller's claims),
-- and the anti-escalation / last-owner rules are enforced explicitly because
-- security definer bypasses the role-guard triggers on membership_roles.
-- ============================================================================

-- ------------------------------------------------------------ students ------
create or replace function public.update_student(
  p_student uuid,
  p_first_name text,
  p_middle_name text,
  p_last_name text,
  p_gender text,
  p_date_of_birth date,
  p_nationality text default null,
  p_address text default null,
  p_previous_school text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  select school_id into v_school from public.students where id = p_student;
  if v_school is null then raise exception 'Student not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'students.update') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_gender not in ('female', 'male') then raise exception 'Invalid gender' using errcode = '22023'; end if;
  update public.students
     set first_name = btrim(p_first_name), middle_name = nullif(btrim(coalesce(p_middle_name, '')), ''),
         last_name = btrim(p_last_name), gender = p_gender, date_of_birth = p_date_of_birth,
         nationality = nullif(btrim(coalesce(p_nationality, '')), ''),
         address = nullif(btrim(coalesce(p_address, '')), ''),
         previous_school = nullif(btrim(coalesce(p_previous_school, '')), '')
   where id = p_student;
end $$;

create or replace function public.set_student_status(p_student uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  if p_status not in ('active', 'suspended', 'transferred', 'graduated', 'withdrawn', 'archived') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  select school_id into v_school from public.students where id = p_student;
  if v_school is null then raise exception 'Student not found' using errcode = 'P0002'; end if;
  -- The students_guard trigger normally enforces this for direct writes; this
  -- function runs as owner, so it must enforce it itself.
  if not public.has_permission(v_school, 'students.archive') then
    raise exception 'Changing a student status requires students.archive' using errcode = '42501';
  end if;
  update public.students set status = p_status where id = p_student;
end $$;

-- ----------------------------------------------------------- guardians ------
create or replace function public.update_guardian(
  p_guardian uuid,
  p_full_name text,
  p_phone text default null,
  p_email text default null,
  p_occupation text default null,
  p_address text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  select school_id into v_school from public.guardians where id = p_guardian;
  if v_school is null then raise exception 'Guardian not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'guardians.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_full_name is null or char_length(btrim(p_full_name)) < 2 or char_length(btrim(p_full_name)) > 160 then
    raise exception 'Guardian name must be 2-160 characters' using errcode = '22023';
  end if;
  update public.guardians
     set full_name = btrim(p_full_name),
         phone = nullif(btrim(coalesce(p_phone, '')), ''),
         email = nullif(btrim(coalesce(p_email, '')), ''),
         occupation = nullif(btrim(coalesce(p_occupation, '')), ''),
         address = nullif(btrim(coalesce(p_address, '')), '')
   where id = p_guardian;
end $$;

create or replace function public.set_guardian_relationship(
  p_student uuid, p_guardian uuid, p_relationship text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  if p_relationship not in ('mother', 'father', 'guardian', 'grandparent', 'sibling', 'other') then
    raise exception 'Invalid relationship' using errcode = '22023';
  end if;
  select school_id into v_school from public.student_guardians
   where student_id = p_student and guardian_id = p_guardian;
  if v_school is null then raise exception 'Guardian link not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'guardians.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.student_guardians set relationship = p_relationship
   where school_id = v_school and student_id = p_student and guardian_id = p_guardian;
end $$;

-- ------------------------------------------------------------- members ------
-- "Remove from this school". Deliberately NOT a delete of the person:
--   * the membership is marked 'removed' (access dies; history survives),
--   * role rows are deleted (audit trigger records the change),
--   * their employee record is terminated, if any,
--   * payments, invoices, attendance, audit logs and the user account itself
--     are untouched — removing a bursar must never erase the books.
create or replace function public.remove_member(p_membership uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
  v_user uuid;
  v_target_is_owner boolean;
  v_caller_is_owner boolean;
begin
  select school_id, user_id into v_school, v_user
    from public.school_memberships where id = p_membership;
  if v_school is null then raise exception 'Member not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'members.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if v_user = auth.uid() then
    raise exception 'You cannot remove yourself' using errcode = '23514';
  end if;
  select exists (
    select 1 from public.membership_roles mr
    join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
    where mr.membership_id = p_membership and r.key = 'school_owner'
  ) into v_target_is_owner;
  v_caller_is_owner := 'school_owner' = any (public.my_role_keys(v_school));
  if v_target_is_owner and not v_caller_is_owner then
    raise exception 'Only an owner can remove another owner' using errcode = '42501';
  end if;
  if public.would_remove_last_owner(v_school, p_membership) then
    raise exception 'A school must always keep at least one active owner' using errcode = '23514';
  end if;

  delete from public.membership_roles where membership_id = p_membership;
  update public.school_memberships set status = 'removed' where id = p_membership;
  update public.employees set status = 'terminated'
   where membership_id = p_membership and status <> 'terminated';
  perform public.write_audit(v_school, 'member.removed', 'membership', p_membership::text, '{}'::jsonb);
end $$;

-- Change a member's role. Replaces the raw delete+insert the application used
-- to do, so can_assign_role (anti-escalation) and the last-owner rule hold
-- even though this runs as owner.
create or replace function public.change_member_role(p_membership uuid, p_role_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
  v_user uuid;
  v_role_key text;
  v_was_owner boolean;
  v_full_name text;
  v_email text;
  v_emp_id uuid;
  v_emp_number text;
  c record;
  v_is_staff boolean;
begin
  select m.school_id, m.user_id into v_school, v_user
    from public.school_memberships m where m.id = p_membership and m.status <> 'removed';
  if v_school is null then raise exception 'Member not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'members.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  select key into v_role_key from public.roles where school_id = v_school and id = p_role_id;
  if v_role_key is null then raise exception 'Role not found in this school' using errcode = 'P0002'; end if;

  -- The caller must be allowed to assign the NEW role ...
  if not public.can_assign_role(v_school, p_role_id) then
    raise exception 'You are not allowed to assign this role' using errcode = '42501';
  end if;
  -- ... and to take away every role currently held (else this would demote
  -- an owner the caller could never have promoted).
  for c in select mr.role_id from public.membership_roles mr where mr.membership_id = p_membership
  loop
    if not public.can_assign_role(v_school, c.role_id) then
      raise exception 'You are not allowed to remove one of this member''s roles' using errcode = '42501';
    end if;
  end loop;

  select exists (
    select 1 from public.membership_roles mr
    join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
    where mr.membership_id = p_membership and r.key = 'school_owner'
  ) into v_was_owner;
  if v_was_owner and v_role_key <> 'school_owner'
     and public.would_remove_last_owner(v_school, p_membership) then
    raise exception 'A school must always keep at least one active owner' using errcode = '23514';
  end if;

  delete from public.membership_roles where membership_id = p_membership;
  insert into public.membership_roles (school_id, membership_id, role_id, assigned_by)
  values (v_school, p_membership, p_role_id, auth.uid());

  -- Keep the HR record consistent with the role, like the old code intended:
  -- staff roles get an employee row (created if missing, reactivated if it was
  -- terminated); any other role terminates the employee row.
  select pr.full_name, u.email into v_full_name, v_email
    from public.profiles pr join auth.users u on u.id = pr.id where pr.id = v_user;
  v_is_staff := v_role_key in ('teacher', 'headmaster', 'accountant', 'receptionist', 'academic_officer', 'school_admin');

  select id into v_emp_id from public.employees where membership_id = p_membership;
  if v_is_staff then
    if v_emp_id is null then
      v_emp_number := 'EMP-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
      insert into public.employees (school_id, membership_id, employee_number, full_name, email, job_title, status)
      values (v_school, p_membership, v_emp_number, coalesce(nullif(btrim(v_full_name), ''), 'Staff member'),
              v_email, v_role_key, 'active');
    else
      update public.employees set status = 'active', job_title = v_role_key, updated_at = now() where id = v_emp_id;
    end if;
  else
    update public.employees set status = 'terminated', updated_at = now() where id = v_emp_id and status <> 'terminated';
  end if;

  perform public.write_audit(v_school, 'member.role_changed', 'membership', p_membership::text,
                             jsonb_build_object('role', v_role_key));
end $$;

revoke all on function public.update_student(uuid, text, text, text, text, date, text, text, text) from public;
revoke all on function public.set_student_status(uuid, text) from public;
revoke all on function public.update_guardian(uuid, text, text, text, text, text) from public;
revoke all on function public.set_guardian_relationship(uuid, uuid, text) from public;
revoke all on function public.remove_member(uuid) from public;
revoke all on function public.change_member_role(uuid, uuid) from public;
grant execute on function public.update_student(uuid, text, text, text, text, date, text, text, text) to authenticated;
grant execute on function public.set_student_status(uuid, text) to authenticated;
grant execute on function public.update_guardian(uuid, text, text, text, text, text) to authenticated;
grant execute on function public.set_guardian_relationship(uuid, uuid, text) to authenticated;
grant execute on function public.remove_member(uuid) to authenticated;
grant execute on function public.change_member_role(uuid, uuid) to authenticated;
