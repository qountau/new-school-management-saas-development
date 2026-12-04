-- S2-020: reminder suppression was invisible; the 'suppressed' counter was always 0.
--
-- The original reminder job (20261130000003_phase3_reminders.sql) wrote a
-- reminder_log row with status 'suppressed' whenever an invoice had been settled
-- or voided between the scan and the send, and incremented a 'suppressed'
-- counter. The later rewrite dropped that branch and replaced it with a bare
-- `v_skipped_stages := v_skipped_stages + 1; continue;`, so:
--   * v_suppressed was structurally always 0 in the returned summary; and
--   * a "parent paid just before the reminder" event left NO trace at all,
--     making it impossible to tell "no reminder was due" from "a reminder was
--     deliberately withheld".
--
-- This restores the suppression record. It is non-financial: no SMS is queued.
--
-- Two supporting changes:
--   * the suppressed row uses dedup_key || ':suppressed'. reminder_log is
--     UNIQUE(school_id, dedup_key); sharing the key would let a suppression
--     permanently block a later real reminder for the same invoice/stage/day,
--     and the two outcomes are different facts that both deserve a row.
--   * the early "already logged?" pre-check is removed. It is made redundant by
--     the atomic ON CONFLICT claim added in S2-018, and keeping it would skip the
--     suppression branch whenever any row for the key already existed.
--
-- Rollback: reverting restores a counter that can never be non-zero. No objects
-- added, altered or dropped; CREATE OR REPLACE preserves the existing grants.
CREATE OR REPLACE FUNCTION public.run_reminder_generation()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_actor uuid;
  v_claim_token uuid;
begin
  -- S2-018: this job is invoked by the cron route under `maintenance_service` with
  -- NO request identity, so auth.uid() is NULL. message_outbox.created_by is
  -- `not null default auth.uid()`, so every enqueue raised 23502 and NO reminder
  -- could ever be queued. Attribute the row to the platform automation identity,
  -- which is the account the scheduled jobs are documented to act as.
  v_actor := public.platform_automation_actor();
  for v_stage in
    select rs.*, s.name as school_name
    from public.reminder_stages rs
    join public.schools s on s.id = rs.school_id and s.status = 'active'
    where rs.is_active
    order by rs.school_id, rs.sort_order, rs.offset_days
  loop
    -- S2-018: v_last_school starts null and `<> null` is null, so the FIRST school
    -- was never counted (the summary always under-reported schools by one).
    if v_stage.school_id is distinct from v_last_school then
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

        -- Re-check balance (authoritative)
        if not exists (
          select 1 from public.invoice_balances
           where school_id = v_stage.school_id and invoice_id = v_inv.invoice_id and balance > 0
        ) then
          -- S2-020: record the suppression instead of silently skipping, so the
          -- 'suppressed' counter and the reminder history are meaningful. The
          -- counter was structurally always 0 because nothing ever incremented it.
          insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                          guardian_id, student_id, channel, status, dedup_key,
                                          amount, balance, due_date, suppress_reason)
          values (v_stage.school_id, v_inv.invoice_id, v_stage.id, v_stage.name,
                  v_guardian.guardian_id, v_inv.student_id, 'sms', 'suppressed',
                  v_dedup || ':suppressed',
                  v_inv.amount_due, v_inv.balance, v_inv.due_on,
                  'Invoice fully paid or voided before the reminder was sent')
          on conflict (school_id, dedup_key) do nothing;
          v_suppressed := v_suppressed + 1;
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

        -- S2-018: the read-then-insert dedup above is not atomic. reminder_log has
        -- UNIQUE(school_id, dedup_key), so a concurrent run that lost that race used
        -- to raise 23505 and abort the WHOLE job -- losing every later stage for
        -- every later school, not just the duplicate. Claim the row atomically and
        -- skip if another run already owns it. The claim happens BEFORE the outbox
        -- enqueue so a losing run cannot emit a duplicate SMS.
        insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                        guardian_id, student_id, channel, status, dedup_key,
                                        amount, balance, due_date, suppress_reason)
        values (v_stage.school_id, v_inv.invoice_id, v_stage.id, v_stage.name,
                v_guardian.guardian_id, v_inv.student_id, 'sms', 'queued', v_dedup,
                v_inv.amount_due, v_inv.balance, v_inv.due_on, null)
        on conflict (school_id, dedup_key) do nothing
        -- reminder_log.id is bigint (identity sequence), so a uuid sentinel is used
        -- to detect "another run already claimed this key" -- DO NOTHING returns no
        -- row and leaves the variable null.
        returning gen_random_uuid() into v_claim_token;

        if v_claim_token is null then
          -- Another concurrent run claimed this reminder; do not double-send.
          v_skipped_stages := v_skipped_stages + 1;
          continue;
        end if;

        insert into public.message_outbox (school_id, student_id, guardian_id, subject, body, channel, status, created_by)
        values (v_stage.school_id, v_inv.student_id, v_guardian.guardian_id,
                'Fee reminder: ' || v_stage.name, v_body, 'sms', 'queued', v_actor);

        v_queued := v_queued + 1;
      end loop;
    end loop;
  end loop;

  return jsonb_build_object('queued', v_queued, 'suppressed', v_suppressed,
                            'skipped', v_skipped_stages, 'schools', v_schools);
end $function$
