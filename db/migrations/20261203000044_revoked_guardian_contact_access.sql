-- ============================================================================
-- Cycle R9 — a revoked guardian link must stop granting access to the guardian's
-- own contact record.
--
-- S1-026 (High). `guardians_select` was:
--
--   create policy guardians_select on public.guardians for select to authenticated
--     using (public.has_permission(school_id, 'students.view')
--         or public.has_permission(school_id, 'guardians.manage')
--         or ((user_id = auth.uid()) and public.is_school_member(school_id)));
--
-- The third branch trusts `guardians.user_id` and never consults
-- `public.student_guardians.active`. Revocation
-- (`set_student_guardian_active(p_student, p_guardian, false)`) flips `sg.active`
-- and deliberately leaves `guardians.user_id` attached so the record can be
-- re-linked; every other guardian-derived helper — `is_guardian_of`,
-- `my_guardian_student_ids`, `can_view_student_finance`, and the
-- `student_guardians`, `students`, `message_outbox` and `notifications` policies —
-- checks `sg.active`.
--
-- `guardians_select` was the only guardian-derived predicate in the schema that
-- did not. Reproduced as a `parent` member with an empty permission set,
-- `.cache/r9-guardian-revoked.mjs`:
--
--   before: select full_name, phone, address from public.guardians where id=<own>  -> 1 row
--   set_student_guardian_active(<child>, <guardian>, false)
--   after : select full_name, phone, address from public.guardians where id=<own>  -> 1 row
--           is_guardian_of(<school>,<child>) -> false ; my_guardian_student_ids -> {}
--
-- A family the school has removed from a child therefore keeps a guaranteed read
-- of the adult's contact record (full name, phone, email, occupation, address)
-- plus confirmation that the record still exists, produced by the very table that
-- is supposed to model the removal.
--
-- This is the same *class* as cycle R7's S1-021 (revocation modelled on
-- `student_guardians.active` but not honoured by a consumer). R7 fixed the
-- fan-out functions; this is the one remaining reader.
--
-- Fix: the self-service branch now requires an ACTIVE link to a student in the
-- same school. Staff branches are untouched, so a guardian record stays fully
-- visible to `students.view` / `guardians.manage` holders after revocation and
-- the record can be re-linked by staff exactly as before.
-- ============================================================================

drop policy if exists guardians_select on public.guardians;

create policy guardians_select on public.guardians for select to authenticated
  using (
    public.has_permission(school_id, 'students.view')
    or public.has_permission(school_id, 'guardians.manage')
    or (
      user_id = auth.uid()
      and public.is_school_member(school_id)
      -- the guardian's own access is the ACTIVE link, not the mere existence of
      -- an account pointer left behind by a revocation
      and exists (
        select 1
          from public.student_guardians sg
          join public.students st
            on st.school_id = sg.school_id and st.id = sg.student_id
         where sg.school_id = guardians.school_id
           and sg.guardian_id = guardians.id
           and sg.active
      )
    )
  );

comment on policy guardians_select on public.guardians is
  'Cycle R9 (S1-026): the self-service branch requires an active student_guardians link, so a revoked guardian loses read access to its own contact record. Staff branches unchanged.';
