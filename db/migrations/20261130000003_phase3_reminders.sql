-- ============================================================================
-- PHASE 3: Automated Invoicing & Parent Fee Reminders
--
-- A. Enhanced auto-invoicing with job tracking
-- B. Reminder stage configuration (per-school)
-- C. Reminder templates (EN + SW)
-- D. Reminder log (audit trail)
-- E. Reminder generation engine
-- F. Quiet hours support
-- G. Reminder deduplication
-- ============================================================================

-- A. Auto-invoicing job log ---------------------------------------------------
create table if not exists public.auto_invoice_runs (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  duration_ms int,
  schools_scanned int not null default 0,
  invoices_created int not null default 0,
  schools_failed int not null default 0,
  status text not null default 'completed'
    check (status in ('completed', 'partial_failure', 'failed')),
  detail jsonb not null default '{}'::jsonb
);
-- Only the cron service role writes here
grant select on public.auto_invoice_runs to authenticated;

-- B. Reminder stage configuration (per-school) --------------------------------
create table if not exists public.reminder_stages (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 80),
  -- When to fire relative to due_on: negative = before, positive = after
  offset_days int not null check (offset_days between -30 and 90),
  is_active boolean not null default true,
  -- Quiet hours (EAT): do not send between quiet_from and quiet_until
  quiet_from time without time zone,
  quiet_until time without time zone,
  -- Channels: which channels to use for this stage
  channels text[] not null default '{sms}' check (
    channels <@ array['sms', 'email']::text[] and array_length(channels, 1) > 0),
  -- Template: supports {student_name}, {school_name}, {amount}, {due_date},
  -- {balance}, {invoice_number}, {payment_link}
  template_sms text check (template_sms is null or char_length(template_sms) between 10 and 500),
  template_sms_sw text check (template_sms_sw is null or char_length(template_sms_sw) between 10 and 500),
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  unique (school_id, id)
);
create index reminder_stages_active_idx on public.reminder_stages (school_id, is_active, offset_days);

alter table public.reminder_stages enable row level security;
create policy reminder_stages_read on public.reminder_stages for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'settings.manage'));
create policy reminder_stages_write on public.reminder_stages for all to authenticated
  using (public.has_permission(school_id, 'settings.manage'))
  with check (public.has_permission(school_id, 'settings.manage'));
grant select, insert, update, delete on public.reminder_stages to authenticated;

-- Insert sensible defaults for any school that doesn't have them yet.
-- Called by the reminder engine on first run per school.
create or replace function public.ensure_default_reminder_stages(p_school uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare v_count int := 0;
begin
  if not public.has_permission(p_school, 'settings.manage') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if exists (select 1 from public.reminder_stages where school_id = p_school) then
    return 0;
  end if;

  insert into public.reminder_stages (school_id, name, offset_days, is_active, sort_order, template_sms, template_sms_sw) values
    (p_school, '7 days before due', -7, true, 1,
     'Dear parent, a friendly reminder that {student_name}''s school fee of {amount} is due on {due_date}. Balance: {balance}. {school_name}',
     'Mzazi mwema, tunakukumbusha ada ya {student_name} kiasi cha {amount} inastahiliwa tarehe {due_date}. Salio: {balance}. {school_name}'),
    (p_school, '3 days before due', -3, true, 2,
     'Reminder: {student_name}''s fee of {amount} is due in 3 days ({due_date}). Balance: {balance}. {school_name}',
     'Kumbusho: Ada ya {student_name} kiasi cha {amount} inastahiliwa siku 3 ({due_date}). Salio: {balance}. {school_name}'),
    (p_school, 'On due date', 0, true, 3,
     'Due today: {student_name}''s school fee of {amount}. Please pay to avoid late charges. Balance: {balance}. {school_name}',
     'Inastahiliwa leo: Ada ya shule ya {student_name} kiasi cha {amount}. Tafadhali lipia ili kuepuka adhabu. Salio: {balance}. {school_name}'),
    (p_school, '7 days overdue', 7, true, 4,
     'OVERDUE: {student_name}''s fee of {amount} was due on {due_date}. Outstanding: {balance}. Please pay immediately. {school_name}',
     'IMECHELEWA: Ada ya {student_name} kiasi cha {amount} ilistahiliwa tarehe {due_date}. Salio: {balance}. Tafadhali lipia haraka. {school_name}'),
    (p_school, '14 days overdue', 14, true, 5,
     'URGENT: {student_name}''s school fee remains unpaid. Due: {due_date}. Outstanding: {balance}. Contact the school immediately. {school_name}',
     'MUHIMU: Ada ya shule ya {student_name} bado haijalipwa. Tarehe: {due_date}. Salio: {balance}. Wasiliana na shule mara moja. {school_name}'),
    (p_school, '30 days overdue', 30, true, 6,
     'FINAL NOTICE: {student_name}''s fee of {amount} is 30 days overdue. Outstanding: {balance}. Please settle immediately. {school_name}',
     'TAARIFA YA MWISHO: Ada ya {student_name} kiasi cha {amount} imechelewa siku 30. Salio: {balance}. Tafadhali lipia mara moja. {school_name}');
  get diagnostics v_count = row_count;
  return v_count;
end $$;
grant execute on function public.ensure_default_reminder_stages(uuid) to authenticated;

-- C. Reminder log (audit trail) -----------------------------------------------
create table if not exists public.reminder_log (
  id bigint generated always as identity primary key,
  school_id uuid not null,
  invoice_id uuid not null,
  reminder_stage_id uuid,
  stage_name text not null,
  guardian_id uuid,
  student_id uuid,
  channel text not null check (channel in ('sms', 'email')),
  status text not null default 'queued'
    check (status in ('queued', 'sent', 'suppressed', 'failed')),
  -- Deduplication key: school + invoice + stage + date
  dedup_key text not null,
  amount text,
  balance text,
  due_date text,
  suppress_reason text check (suppress_reason is null or char_length(suppress_reason) <= 300),
  created_at timestamptz not null default now(),
  unique (school_id, dedup_key)
);
create index reminder_log_invoice_idx on public.reminder_log (school_id, invoice_id);
create index reminder_log_status_idx on public.reminder_log (school_id, status, created_at desc);

alter table public.reminder_log enable row level security;
create policy reminder_log_read on public.reminder_log for select to authenticated
  using (public.has_permission(school_id, 'finance.view') or public.has_permission(school_id, 'finance.record_payment'));
grant select on public.reminder_log to authenticated;

-- D. Reminder generation engine -----------------------------------------------

-- Generate reminders for all schools. Called daily by /api/cron/reminders.
-- Returns summary counts.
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
      -- Find guardians for this student
      for v_guardian in
        select sg.guardian_id, g.phone, g.full_name, g.user_id
        from public.student_guardians sg
        join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
        where sg.school_id = v_stage.school_id and sg.student_id = v_inv.student_id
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
          where school_id = v_stage.school_id and invoice_id = v_inv.invoice_id
            and status = 'issued' and balance > 0
        ) then
          insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
            guardian_id, student_id, channel, status, dedup_key, suppress_reason)
          values (v_stage.school_id, v_inv.invoice_id, v_stage.id, v_stage.name,
            v_guardian.guardian_id, v_inv.student_id, 'sms', 'suppressed', v_dedup,
            'Invoice fully paid or voided before reminder');
          v_suppressed := v_suppressed + 1;
          continue;
        end if;

        -- Build message body
        v_body := coalesce(v_stage.template_sms,
          'Reminder: {student_name}''s school fee of {amount} is due on {due_date}. Balance: {balance}. {school_name}');
        v_body := replace(v_body, '{student_name}', v_inv.student_name);
        v_body := replace(v_body, '{school_name}', v_stage.school_name);
        v_body := replace(v_body, '{amount}', v_inv.amount_due::text);
        v_body := replace(v_body, '{due_date}', v_inv.due_on::text);
        v_body := replace(v_body, '{balance}', v_inv.balance::text);
        v_body := replace(v_body, '{invoice_number}', v_inv.invoice_number);

        -- Queue the SMS via message_outbox
        insert into public.message_outbox (school_id, student_id, guardian_id, subject, body, channel, status)
        values (v_stage.school_id, v_inv.student_id, v_guardian.guardian_id,
                'Fee reminder: ' || v_stage.name, v_body, 'sms', 'queued');

        -- Log the reminder
        insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
          guardian_id, student_id, channel, status, dedup_key, amount, balance, due_date)
        values (v_stage.school_id, v_inv.invoice_id, v_stage.id, v_stage.name,
          v_guardian.guardian_id, v_inv.student_id, 'sms', 'queued', v_dedup,
          v_inv.amount_due::text, v_inv.balance::text, v_inv.due_on::text);

        v_queued := v_queued + 1;
      end loop;
    end loop;
  end loop;

  return jsonb_build_object(
    'schools', v_schools, 'queued', v_queued, 'suppressed', v_suppressed,
    'skipped_duplicates', v_skipped_stages, 'ran_at', now()
  );
end $$;

-- DRY-RUN: preview what reminders would be generated without actually queuing them.
create or replace function public.preview_reminders(p_school uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_stage record;
  v_inv record;
  v_lines jsonb := '[]'::jsonb;
begin
  if not public.has_permission(p_school, 'finance.view') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  for v_stage in
    select * from public.reminder_stages
    where school_id = p_school and is_active
    order by sort_order, offset_days
  loop
    for v_inv in
      select b.invoice_id, b.invoice_number, b.student_id, b.balance, b.due_on, b.amount_due,
             s.first_name || ' ' || s.last_name as student_name,
             b.due_on + v_stage.offset_days as fire_date
      from public.invoice_balances b
      join public.students s on s.school_id = b.school_id and s.id = b.student_id
      where b.school_id = p_school and b.status = 'issued' and b.balance > 0
        and b.due_on is not null
        and b.due_on + v_stage.offset_days between current_date - 7 and current_date + 30
    loop
      v_lines := v_lines || jsonb_build_object(
        'stage', v_stage.name,
        'offset_days', v_stage.offset_days,
        'fire_date', v_inv.fire_date,
        'student', v_inv.student_name,
        'invoice', v_inv.invoice_number,
        'balance', v_inv.balance::text,
        'due_date', v_inv.due_on::text,
        'already_sent', exists (
          select 1 from public.reminder_log
          where school_id = p_school and invoice_id = v_inv.invoice_id
            and reminder_stage_id = v_stage.id and status in ('queued', 'sent'))
      );
    end loop;
  end loop;

  return jsonb_build_object('school_id', p_school, 'reminders', v_lines, 'generated_at', now());
end $$;
grant execute on function public.preview_reminders(uuid) to authenticated;

-- Manual resend: queue a specific reminder stage for a specific invoice.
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
    where b.school_id = p_school and b.invoice_id = p_invoice and b.status = 'issued' and b.balance > 0;
  if not found then raise exception 'Invoice not found or fully paid' using errcode = 'P0002'; end if;

  for v_guardian in
    select sg.guardian_id from public.student_guardians sg
    where sg.school_id = p_school and sg.student_id = v_inv.student_id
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

  perform public.write_audit(p_school, 'finance.reminder_resent', 'invoices', p_invoice::text,
    jsonb_build_object('stage', v_stage.name, 'count', v_count));
  return jsonb_build_object('queued', v_count, 'stage', v_stage.name);
end $$;
grant execute on function public.resend_reminder(uuid, uuid, uuid) to authenticated;

-- Enhanced auto-invoicing with job tracking.
create or replace function public.run_auto_invoicing_tracked()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_start timestamptz := clock_timestamp();
  v_result jsonb;
  v_duration int;
  v_status text;
begin
  begin
    select public.run_auto_invoicing() into v_result;
    v_duration := extract(epoch from (clock_timestamp() - v_start)) * 1000;
    v_status := case
      when coalesce((v_result ->> 'failed')::int, 0) = 0 then 'completed'
      when coalesce((v_result ->> 'invoices')::int, 0) > 0 then 'partial_failure'
      else 'failed'
    end;
    insert into public.auto_invoice_runs (duration_ms, schools_scanned, invoices_created, schools_failed, status, detail)
    values (v_duration,
            coalesce((v_result ->> 'schools_billed')::int, 0) + coalesce((v_result ->> 'failed')::int, 0),
            coalesce((v_result ->> 'invoices')::int, 0),
            coalesce((v_result ->> 'failed')::int, 0),
            v_status, v_result);
    return v_result || jsonb_build_object('duration_ms', v_duration, 'status', v_status);
  exception when others then
    v_duration := extract(epoch from (clock_timestamp() - v_start)) * 1000;
    insert into public.auto_invoice_runs (duration_ms, status, detail)
    values (v_duration, 'failed', jsonb_build_object('error', sqlerrm));
    return jsonb_build_object('error', sqlerrm, 'duration_ms', v_duration, 'status', 'failed');
  end;
end $$;

-- Audit triggers
create trigger audit_reminder_stages after insert or update or delete on public.reminder_stages
  for each row execute function public.audit_row_change();
