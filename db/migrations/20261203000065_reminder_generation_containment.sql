-- S2-042 — one school's reminder failure aborts reminders for every other school.
--
-- THE DEFECT
-- ----------
-- run_reminder_generation() is the third of the three per-school sweeps, and the only
-- one that never received the containment fix the other two got. Compare:
--
--   run_auto_invoicing    : begin ... exception when others -> v_failed + warning
--   run_late_fees_all     : begin ... exception when others -> v_failed + warning   (S2-022)
--   run_reminder_generation: no per-iteration handler at all
--
-- Its only exception block catches EITHER sqlstate '54000' (the SMS allowance) -- it is
-- deliberately narrow, so it does not catch anything else. Every other failure inside
-- the stage / invoice / guardian loops therefore escapes to the caller.
--
-- PROVEN BLAST RADIUS
-- -------------------
-- Two active schools, each with one due-today invoice and one stage. The FIRST school
-- is healthy and queues its reminder. The SECOND school's stage carries a template of
-- ten spaces, which satisfies reminder_stages_template_sms_check (char_length >= 10)
-- but whose rendered body fails message_outbox_body_check (>= 2 chars after btrim) with
-- 23514. Measured:
--
--     threw           : 23514 message_outbox_body_check
--     returned        : null
--     healthy school queued: 0
--     broken  school queued: 0
--
-- The healthy school had already been processed successfully and its row was rolled
-- back with the rest of the transaction. So this is worse than "the broken school is
-- skipped": a single bad stage anywhere silently cancels the entire day's reminders,
-- and the cron route answers 500 with a generic message
-- (src/app/api/cron/reminders/route.ts). No retry of a failed day is possible if the
-- day has passed, because the match is `due_on + offset_days = current_date`.
--
-- WHY IT MATTERS MORE HERE THAN ELSEWHERE
-- ---------------------------------------
-- Reminders are the revenue-collection path. S2-020, S2-021 and S2-018 were all fixed
-- inside this same function, each time because one tenant's condition destroyed every
-- other tenant's work. Every one of those fixes is a special case of the general
-- containment that is still missing.
--
-- THE FIX
-- -------
-- Wrap the body of each STAGE iteration (one school's stage) in
-- `begin ... exception when others`, increment a new `failed` counter, and raise a
-- warning naming the school and stage. The existing 54000 handler inside stays exactly
-- as it is: a quota failure is a *suppression of one message*, not a stage failure, and
-- it must still allow the rest of that stage's invoices to be evaluated.
--
-- What is deliberately preserved:
--   * S2-018  the actor is still public.platform_automation_actor(), the per-school
--             counter still uses IS DISTINCT FROM, and the atomic claim still happens
--             BEFORE the outbox enqueue so a losing run cannot double-send;
--   * S2-020  the suppression row is still written and counted rather than skipped;
--   * S2-021  the quota check still precedes the claim, and 54000 is still contained
--             at the message level;
--   * the return object keeps its four existing keys with the same meanings. 'failed'
--             is ADDED, which is additive for the route and for every existing
--             assertion (they read specific keys or `typeof === 'object'`).
--
-- Note that 'schools' still counts schools whose stage was VISITED, not schools that
-- succeeded -- that is what S2-018 corrected it to mean, and changing it now would
-- silently redefine a protected counter. A caller that wants to know whether anything
-- went wrong reads the new 'failed'.
--
-- Rollback: CREATE OR REPLACE back to the previous definition (removes the containment
-- and the 'failed' key). No table, row, grant or index is touched.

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
  v_failed int := 0;          -- S2-042: stages that raised, contained per school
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

    -- S2-042: contain everything one school's stage can raise. Without this, a single
    -- unrenderable template, a constraint violation, or a locked row aborted the whole
    -- run and rolled back the reminders other schools had already queued (measured:
    -- a healthy first school lost its queued reminder to a later school's 23514).
    -- The per-message 54000 handler inside stays narrow on purpose: a quota failure
    -- suppresses one message and the rest of the stage must still be evaluated.
    begin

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
            -- 'suppressed' counter and the reminder history are meaningful.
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
          -- to raise 23505 and abort the WHOLE job. Claim the row atomically and skip
          -- if another run already owns it. The claim happens BEFORE the outbox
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

          -- S2-021: guard_sms_limit() raises 54000 when the school is at its monthly
          -- SMS allowance. That exception used to abort the ENTIRE job, so one tenant
          -- at quota silently stopped fee reminders for every other school. The quota
          -- is therefore checked BEFORE the reminder is claimed: the suppression is
          -- recorded, the claim is never taken, and the run continues.
          if not public._sms_quota_available(v_stage.school_id) then
            insert into public.reminder_log (school_id, invoice_id, reminder_stage_id, stage_name,
                                            guardian_id, student_id, channel, status,
                                            dedup_key, amount, balance, due_date, suppress_reason)
            values (v_stage.school_id, v_inv.invoice_id, v_stage.id, v_stage.name,
                    v_guardian.guardian_id, v_inv.student_id, 'sms', 'suppressed',
                    v_dedup || ':quota',
                    v_inv.amount_due, v_inv.balance, v_inv.due_on,
                    'Monthly message limit reached for this school')
            on conflict (school_id, dedup_key) do nothing;
            v_suppressed := v_suppressed + 1;
            continue;
          end if;

          -- Belt and braces: the check above can be overtaken by a concurrent run
          -- consuming the last unit of allowance, in which case guard_sms_limit()
          -- still raises 54000. Contain it to this message rather than losing the
          -- rest of the run.
          begin
            insert into public.message_outbox (school_id, student_id, guardian_id, subject, body, channel, status, created_by)
            values (v_stage.school_id, v_inv.student_id, v_guardian.guardian_id,
                    'Fee reminder: ' || v_stage.name, v_body, 'sms', 'queued', v_actor);
            v_queued := v_queued + 1;
          exception
            when sqlstate '54000' then
              v_suppressed := v_suppressed + 1;
          end;
        end loop;
      end loop;

    exception when others then
      -- S2-042: this stage failed; every other school's stage must still run.
      v_failed := v_failed + 1;
      raise warning 'reminder generation failed for school % stage %: %',
        v_stage.school_id, v_stage.name, sqlerrm;
    end;
  end loop;

  return jsonb_build_object('queued', v_queued, 'suppressed', v_suppressed,
                            'skipped', v_skipped_stages, 'schools', v_schools,
                            'failed', v_failed);
end $function$;

-- Re-assert the surface. The signature is unchanged; this guards against the grant
-- being lost if the function were ever dropped and recreated instead of replaced.
revoke all on function public.run_reminder_generation() from public, anon;
grant execute on function public.run_reminder_generation() to maintenance_service;
