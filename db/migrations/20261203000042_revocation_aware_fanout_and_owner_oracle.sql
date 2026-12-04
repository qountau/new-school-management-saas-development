-- ============================================================================
-- Cycle R7 — outbound fan-out must honour guardian revocation, and the
-- last-owner probe must stop answering questions about other tenants.
--
-- S1-021 (High). `set_student_guardian_active(p_student, p_guardian, false)` is
-- the modelled revocation path: it flips `student_guardians.active`, writes a
-- `guardian_link.revoked` audit row, and is covered by the R5 revocation tests.
-- Three of the four fan-out functions ignored it:
--
--   * `notify_announcement()` selected every guardian with an account and never
--     looked at `sg.active`, so a revoked guardian kept receiving announcements;
--   * `resend_reminder()` did the same for child-specific fee reminders, which
--     is exactly the "no new child-specific messages for a revoked guardian"
--     requirement;
--   * `run_reminder_generation()` (the scheduled worker) had the same gap.
--
-- `send_message()` filtered `sg.active` already, which is why the defect only
-- showed on the announcement and reminder journeys.
--
-- `notify_announcement()` had two further defects in the same function:
--   * it was not idempotent — two calls for one published announcement created
--     two notifications per recipient (observed 12 rows for 3 recipients);
--   * a guardian who is also an active staff member received the announcement
--     twice in a single call, because the guardian branch and the staff branch
--     both inserted.
--
-- S1-023 (High). The `audience` column was not honoured in the direction that
-- matters. The staff branch addressed *every* active membership, and a parent is
-- an active membership holding the `parent` system role — so an announcement
-- authored for staff only was fanned out to guardians. Observed: audience 'staff'
-- produced a notification for a parent account, while audience 'guardians'
-- correctly skipped staff.
--
-- S1-022 (Medium). `would_remove_last_owner(p_school, p_membership)` is SECURITY
-- DEFINER, STABLE, executable by `authenticated`, and answered for *any* school.
-- It is a boolean existence oracle: `true` meant "this membership id holds the
-- school_owner role at that school", `false` meant "it does not". Any signed-in
-- user of any tenant could therefore probe another tenant's membership ids.
--
-- Fix: add `notifications.announcement_id`, give the announcement fan-out a
-- per-recipient idempotency key, filter `sg.active` everywhere a guardian is
-- addressed, and require `members.manage` (or a trusted definer/owner session)
-- before answering the last-owner question.
-- ============================================================================

-- ------------------------------------------- per-recipient announcement key --
alter table public.notifications add column if not exists announcement_id uuid;
do $$ begin
  alter table public.notifications add constraint notifications_announcement_fkey
    foreign key (school_id, announcement_id) references public.announcements (school_id, id) on delete cascade;
exception when duplicate_object then null;
end $$;
-- One notification per (school, recipient, announcement). Partial, because every
-- other notification kind leaves the column null.
create unique index if not exists notifications_announcement_once
  on public.notifications (school_id, user_id, announcement_id) where announcement_id is not null;

-- ------------------------------------------------------- announcement fan-out --
create or replace function public.notify_announcement(p_school uuid, p_announcement uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_audience text;
  v_title text;
  v_rows int := 0;
  v_count int := 0;
begin
  if not public.has_permission(p_school, 'announcements.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select audience, title into v_audience, v_title from public.announcements
    where school_id = p_school and id = p_announcement and status = 'published';
  if v_audience is null then
    raise exception 'Announcement not found or not published' using errcode = 'P0002';
  end if;

  if v_audience in ('all', 'guardians') then
    -- Only guardians holding at least one *active* link to a student of this
    -- school are addressed; a revoked link means no new notifications.
    insert into public.notifications (school_id, user_id, kind, title, body, link, announcement_id)
    select p_school, g.user_id, 'announcement', v_title, 'Announcement published', '/announcements', p_announcement
    from public.guardians g
    where g.school_id = p_school and g.user_id is not null
      and exists (
        select 1 from public.student_guardians sg
         where sg.school_id = g.school_id and sg.guardian_id = g.id and sg.active
      )
      and not exists (
        select 1 from public.notifications n
         where n.school_id = p_school and n.user_id = g.user_id and n.announcement_id = p_announcement
      );
    get diagnostics v_rows = row_count;
    v_count := v_count + v_rows;
  end if;
  if v_audience in ('all', 'staff') then
    insert into public.notifications (school_id, user_id, kind, title, body, link, announcement_id)
    select p_school, m.user_id, 'announcement', v_title, 'Announcement published', '/announcements', p_announcement
    from public.school_memberships m
    where m.school_id = p_school and m.status = 'active'
      -- Staff means a membership holding at least one role that is not the
      -- parent/student portal role: guardians are members too, and a
      -- staff-only announcement must not reach them.
      and exists (
        select 1 from public.membership_roles mr
          join public.roles r on r.school_id = mr.school_id and r.id = mr.role_id
         where mr.school_id = m.school_id and mr.membership_id = m.id
           and r.key not in ('parent', 'student')
      )
      and not exists (
        select 1 from public.notifications n
         where n.school_id = p_school and n.user_id = m.user_id and n.announcement_id = p_announcement
      );
    get diagnostics v_rows = row_count;
    v_count := v_count + v_rows;
  end if;
  return v_count;
end $$;

-- --------------------------------------------------------- manual reminders ----
create or replace function public.resend_reminder(p_school uuid, p_invoice uuid, p_stage uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_stage record;
  v_inv record;
  v_guardian record;
  v_body text;
  v_count int := 0;
begin
  if not public.has_permission(p_school, 'finance.record_payment') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  select * into v_stage from public.reminder_stages where school_id = p_school and id = p_stage;
  if not found then raise exception 'Reminder stage not found' using errcode = 'P0002'; end if;

  select b.*, s.first_name || ' ' || s.last_name as student_name, sch.name as school_name
    into v_inv
    from public.invoice_balances b
    join public.students s on s.school_id = b.school_id and s.id = b.student_id
    join public.schools sch on sch.id = b.school_id
   where b.school_id = p_school and b.invoice_id = p_invoice;
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;

  for v_guardian in
    -- `sg.active` is the revocation switch: a revoked guardian gets no new
    -- child-specific message, which is the stated requirement.
    select sg.guardian_id from public.student_guardians sg
    where sg.school_id = p_school and sg.student_id = v_inv.student_id and sg.active
  loop
    v_body := coalesce(v_stage.template_sms,
      'Reminder: {student_name}''s school fee of {amount} is due on {due_date}. Balance: {balance}. {school_name}');
    v_body := replace(v_body, '{student_name}', v_inv.student_name);
    v_body := replace(v_body, '{school_name}', v_inv.school_name);
    v_body := replace(v_body, '{amount}', v_inv.amount_due::text);
    v_body := replace(v_body, '{due_date}', coalesce(v_inv.due_on::text, 'N/A'));
    v_body := replace(v_body, '{balance}', v_inv.balance::text);
    v_body := replace(v_body, '{invoice_number}', v_inv.invoice_number);

    insert into public.message_outbox (school_id, student_id, guardian_id, subject, body, channel, status)
    values (p_school, v_inv.student_id, v_guardian.guardian_id,
            'Fee reminder (manual): ' || v_stage.name, v_body, 'sms', 'queued');
    v_count := v_count + 1;
  end loop;

  if v_count = 0 then
    raise exception 'The student has no active guardians recorded' using errcode = 'P0002';
  end if;

  perform public.write_audit(p_school, 'finance.reminder_resent', 'invoices', p_invoice::text,
    jsonb_build_object('stage', v_stage.name, 'count', v_count));
  return jsonb_build_object('queued', v_count, 'stage', v_stage.name);
end $$;

-- ------------------------------------------------- scheduled reminder worker ---
-- Worker-only (not executable by authenticated), fixed for consistency so the
-- scheduled and manual paths cannot disagree about who is still a guardian.
create or replace function public.run_reminder_generation()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_stage record;
  v_inv record;
  v_guardian record;
  v_dedup text;
  v_body text;
  v_school_name text;
  v_student_name text;
  v_queued int := 0;
  v_suppressed int := 0;
  v_skipped_stages int := 0;
  v_schools int := 0;
  v_last_school uuid := null;
begin
  for v_stage in
    select rs.*, s.name as school_name
    from public.reminder_stages rs
    join public.schools s on s.id = rs.school_id and s.status = 'active'
    where rs.is_active
    order by rs.school_id, rs.sort_order, rs.offset_days
  loop
    if v_stage.school_id <> v_last_school then
      v_schools := v_schools + 1;
      v_last_school := v_stage.school_id;
    end if;

    -- Find invoices that match this stage's offset (due_on + offset_days = today)
    for v_inv in
      select b.invoice_id, b.invoice_number, b.student_id, b.balance, b.due_on, b.amount_due,
             s.first_name || ' ' || s.last_name as student_name
      from public.invoice_balances b
      join public.students s on s.school_id = b.school_id and s.id = b.student_id
      where b.school_id = v_stage.school_id
        and b.status = 'issued'
        and b.balance > 0
        and b.due_on is not null
        and b.due_on + v_stage.offset_days = current_date
    loop
      -- Find guardians for this student (active links only).
      for v_guardian in
        select sg.guardian_id, g.phone, g.full_name, g.user_id
        from public.student_guardians sg
        join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
        where sg.school_id = v_stage.school_id and sg.student_id = v_inv.student_id and sg.active
      loop
        -- Deduplication key: school + invoice + stage + today
        v_dedup := v_stage.school_id::text || ':' || v_inv.invoice_id::text || ':' || v_stage.id::text || ':' || current_date::text;

        -- Check if already sent/queued for this combination
        if exists (select 1 from public.reminder_log where school_id = v_stage.school_id and dedup_key = v_dedup) then
          v_skipped_stages := v_skipped_stages + 1;
          continue;
        end if;

        -- Re-check balance (authoritative)
        if not exists (
          select 1 from public.invoice_balances
           where school_id = v_stage.school_id and invoice_id = v_inv.invoice_id and balance > 0
        ) then
          v_skipped_stages := v_skipped_stages + 1;
          continue;
        end if;

        v_body := coalesce(nullif(btrim(v_stage.template_sms), ''), v_stage.template_sms,
          'Reminder: {student_name}''s school fee of {amount} is due on {due_date}. Balance: {balance}. {school_name}');
        v_body := replace(v_body, '{student_name}', v_inv.student_name);
        v_body := replace(v_body, '{school_name}', v_stage.school_name);
        v_body := replace(v_body, '{amount}', v_inv.amount_due::text);
        v_body := replace(v_body, '{due_date}', coalesce(v_inv.due_on::text, 'N/A'));
        v_body := replace(v_body, '{balance}', v_inv.balance::text);
        v_body := replace(v_body, '{invoice_number}', v_inv.invoice_number);

        insert into public.message_outbox (school_id, student_id, guardian_id, subject, body, channel, status)
        values (v_stage.school_id, v_inv.student_id, v_guardian.guardian_id,
                'Fee reminder: ' || v_stage.name, v_body, 'sms', 'queued');

        insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                        guardian_id, student_id, channel, status, dedup_key,
                                        amount, balance, due_date, suppress_reason)
        values (v_stage.school_id, v_inv.invoice_id, v_stage.id, v_stage.name,
                v_guardian.guardian_id, v_inv.student_id, 'sms', 'queued', v_dedup,
                v_inv.amount_due, v_inv.balance, v_inv.due_on, null);
        v_queued := v_queued + 1;
      end loop;
    end loop;
  end loop;

  return jsonb_build_object('queued', v_queued, 'suppressed', v_suppressed,
                            'skipped', v_skipped_stages, 'schools', v_schools);
end $$;

-- --------------------------------------------------- last-owner probe scope ---
-- Answering "is this membership the last owner of school X" is a membership
-- question; it now needs the permission that governs membership management.
-- SECURITY DEFINER callers (set_membership_status, remove_school_member,
-- onboarding) keep working because they run as the definer, not as
-- `authenticated`.
create or replace function public.would_remove_last_owner(p_school uuid, p_membership uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
  -- `current_user` is this function's owner inside a SECURITY DEFINER body, so
  -- the acting role is read from the `role` GUC instead: an API request runs
  -- under `set local role authenticated`, a trusted definer/owner call does not.
  if coalesce(current_setting('role', true), 'none') in ('authenticated', 'anon')
     and not (public.is_platform_admin() or public.has_permission(p_school, 'members.manage')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  return (
    select exists (
      select 1 from public.membership_roles mr join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
      where mr.membership_id = p_membership and r.key = 'school_owner'
    ) and not exists (
      select 1
      from public.membership_roles mr
      join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
      join public.school_memberships m on m.id = mr.membership_id
      where mr.school_id = p_school and r.key = 'school_owner' and m.status = 'active' and m.id <> p_membership
    )
  );
end $$;

revoke all on function public.notify_announcement(uuid, uuid),
  public.resend_reminder(uuid, uuid, uuid),
  public.run_reminder_generation(),
  public.would_remove_last_owner(uuid, uuid) from public, anon;
grant execute on function public.notify_announcement(uuid, uuid),
  public.resend_reminder(uuid, uuid, uuid),
  public.would_remove_last_owner(uuid, uuid) to authenticated;

comment on function public.notify_announcement(uuid, uuid) is
  'Cycle R7: active links only, staff audiences exclude portal roles, and one notification per (school, recipient, announcement).';
comment on function public.resend_reminder(uuid, uuid, uuid) is
  'Cycle R7: a revoked guardian link receives no new child-specific message.';
comment on function public.would_remove_last_owner(uuid, uuid) is
  'Cycle R7: answers only for callers who may manage members of that school.';
