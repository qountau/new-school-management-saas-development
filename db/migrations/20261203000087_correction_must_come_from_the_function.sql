-- ============================================================================
-- S2-072b  THE CORRECTION GATE, TIGHTENED
--
-- 20261203000086 made `approved -> voided` possible and put the signature check in the
-- trigger. The regression test then found a second way in that the audit had not probed:
--
--   authenticated holds column-level UPDATE on exactly (status, void_reason), so an owner
--   holding finance.void_approved_expense could write
--       update public.expenses set status='voided', void_reason='by hand' where id = ...
--   straight from the client. Measured: ACCEPTED. It skipped void_approved_expense, so it
--   recorded no voided_by, no voided_at and no 'expense.voided_after_approval' audit row,
--   and it skipped the closed-period check entirely -- the F1 hole, re-opened through a
--   different door. That is the failure mode S2-071 exists to prevent: a hand-written
--   mutation that looks like a decision.
--
-- Fix: the transition itself now has to come from the function. The function sets a
-- transaction-local token immediately before its single UPDATE; the guard refuses the
-- transition without it. A client cannot set that token for someone else's statement,
-- because it is not reachable through the grants and it dies with the transaction.
-- ============================================================================

create or replace function public.expenses_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Expenses cannot be deleted; void them instead' using errcode = '42501';
  end if;

  -- Nothing about the spend itself may move once recorded.
  if (new.school_id, new.category_id, new.description, new.vendor, new.amount, new.currency,
      new.incurred_on, new.recorded_by, new.backdate_reason)
     is distinct from
     (old.school_id, old.category_id, old.description, old.vendor, old.amount, old.currency,
      old.incurred_on, old.recorded_by, old.backdate_reason) then
    raise exception 'A recorded expense cannot be edited; reject or void it instead' using errcode = '42501';
  end if;

  -- A rejected or voided expense is finished. An approved one may still be corrected to
  -- voided -- the path F4 was missing -- and to nothing else.
  if old.status = 'approved' and new.status not in ('approved','voided') then
    raise exception 'An approved expense can only be corrected to voided' using errcode = '42501';
  end if;
  if old.status in ('rejected','voided') and new.status is distinct from old.status then
    raise exception 'A % expense is final', old.status using errcode = '42501';
  end if;

  if new.status is distinct from old.status and not (
       (old.status = 'pending' and new.status in ('approved','rejected','voided'))
       or (old.status = 'approved' and new.status = 'voided')
     ) then
    raise exception 'A % expense cannot become %', old.status, new.status using errcode = '42501';
  end if;

  -- The decision columns move only together with a decision.
  if new.status is not distinct from old.status
     and ((new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at)
       or (new.rejected_by, new.rejected_at, new.rejection_reason)
          is distinct from (old.rejected_by, old.rejected_at, old.rejection_reason)
       or (new.voided_by, new.voided_at) is distinct from (old.voided_by, old.voided_at)) then
    raise exception 'Approval details change only by deciding the expense' using errcode = '42501';
  end if;

  -- A correction is only ever made through void_approved_expense. Written by hand it would
  -- carry no signature, no period check and no audit entry, so the transition itself is
  -- refused; the function sets the token immediately before its own update.
  if old.status = 'approved' and new.status = 'voided' then
    if coalesce(current_setting('app.expense_correction', true), '') <> 'void_approved_expense' then
      raise exception 'An approved expense is corrected through void_approved_expense, not by hand'
        using errcode = '42501';
    end if;
    if not public.has_permission(new.school_id, 'finance.void_approved_expense') then
      raise exception 'You cannot correct an approved expense in this school' using errcode = '42501';
    end if;
    if new.recorded_by = auth.uid() then
      raise exception 'You cannot void an expense you recorded yourself' using errcode = '42501';
    end if;
  end if;

  return new;
end $$;

-- The same function with one addition: the token. Every other clause is unchanged from
-- 20261203000086, including the order of the checks (status, period, reason, then write).
create or replace function public.void_approved_expense(p_expense uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.expenses%rowtype;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into v from public.expenses where id = p_expense for update;
  if not found then raise exception 'Expense not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v.school_id, 'finance.void_approved_expense') then
    raise exception 'You cannot correct an approved expense in this school' using errcode = '42501';
  end if;
  -- The same separation the approval had: whoever put the spend in cannot take it out.
  if v.recorded_by = auth.uid() then
    raise exception 'You cannot void an expense you recorded yourself' using errcode = '42501';
  end if;
  if v.status <> 'approved' then
    raise exception 'Only an approved expense can be corrected this way (this one is %)', v.status
      using errcode = '55000';
  end if;
  if v_reason is null or char_length(v_reason) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  -- F1 applies here too: removing spend from a closed month still changes it.
  if coalesce(public.money_period_is_closed(v.school_id, v.incurred_on), 'open') = 'closed' then
    raise exception
      'The period containing % is closed. Reopen it before voiding an expense dated in it.',
      v.incurred_on
      using errcode = '22023',
            hint = 'Voiding spend from a closed month would change a figure that was already reported.';
  end if;

  perform set_config('app.expense_correction', 'void_approved_expense', true);
  update public.expenses
     set status = 'voided',
         void_reason = v_reason,
         voided_by = auth.uid(),
         voided_at = now()
   where id = p_expense;
  perform set_config('app.expense_correction', '', true);

  perform public.write_audit(v.school_id, 'expense.voided_after_approval', 'expense', p_expense::text,
    jsonb_build_object('amount', v.amount::text, 'incurred_on', v.incurred_on,
                       'recorded_by', v.recorded_by, 'approved_by', v.approved_by,
                       'voided_by', auth.uid(), 'reason', v_reason));
  return jsonb_build_object('status', 'voided');
end $$;

revoke all on function public.void_approved_expense(uuid, text) from public, anon;
grant execute on function public.void_approved_expense(uuid, text) to authenticated;
