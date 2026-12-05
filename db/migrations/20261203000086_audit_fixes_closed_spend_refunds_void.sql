-- ============================================================================
-- S2-072  WHAT THE ADVERSARIAL AUDIT FOUND (guided audit, cycle 22)
--
-- Four defects, all measured as the role a browser session becomes. Each one is a
-- way the books could tell a story that no permission ever agreed to.
--
--   F1  A closed month still accepted expense DECISIONS. The period gate on
--       expenses is `before update of incurred_on`, but expenses_guard forbids
--       changing incurred_on and the only granted columns are status and
--       void_reason, so that trigger can never fire. decide_expense had no
--       period check of its own. Measured: pending 75,000 dated in a month,
--       accountant closes the month, headmaster approves ->
--       that month's approved spend moved 0 -> 75,000 AFTER the close.
--
--   F2  A refund could be completed on a charge the provider never confirmed.
--       resolve_unmatched_payment demanded provider evidence only on the
--       'applied' branch; complete_unmatched_refund demanded none at all.
--       Measured: the webhook parks a charge with evidence_status='unverified'
--       (provider said "paid" and sent no amount, transaction id or reference),
--       the owner marks refund_required, the owner completes it ->
--       20,000.00 refunded on money that was never credited or verified.
--
--   F4  An approved expense had no correction path, while the UI rendered a
--       Void button for it. Measured: void_expense and decide_expense('voided')
--       -> 55000 "Only a pending expense can be decided"; a direct UPDATE
--       -> 42501 "A approved expense is final"; DELETE -> 42501. A mis-approved
--       expense was permanent and the button could never work.
--
-- (F3 was a TypeScript query string -- status='recorded' after S2-069 removed
--  that status. Fixed in src/dal/finance.ts; there is no SQL to change.)
--
-- Everything below narrows what a browser may do, with one deliberate addition:
-- the correction path for an approved expense, behind one new permission that
-- the owner holds and the desks that record and approve spend do not.
-- ============================================================================

-- ------------------------------------------------------------------- F1 ------
-- A decision changes the month's spend, so it is gated exactly like the record
-- itself. The gate lives in the function, not in a trigger, because the trigger
-- watches the date columns and the date never moves on a decision.
create or replace function public.decide_expense(p_expense uuid, p_decision text, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.expenses%rowtype;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_decision not in ('approved','rejected','voided') then
    raise exception 'A decision must be approved, rejected or voided' using errcode = '22023';
  end if;
  select * into v from public.expenses where id = p_expense for update;
  if not found then raise exception 'Expense not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v.school_id, 'finance.approve_expense') then
    raise exception 'You cannot approve expenses in this school' using errcode = '42501';
  end if;
  -- Separation of duties: the person who recorded the spend does not bless it.
  if v.recorded_by = auth.uid() then
    raise exception 'You cannot decide an expense you recorded yourself' using errcode = '42501';
  end if;
  if v.status <> 'pending' then
    raise exception 'Only a pending expense can be decided (this one is %)', v.status using errcode = '55000';
  end if;
  -- F1: a decision moves the month's spend, and a closed month is immutable. The
  -- decision waits for the reopen, exactly as the insertion already does.
  if coalesce(public.money_period_is_closed(v.school_id, v.incurred_on), 'open') = 'closed' then
    raise exception
      'The period containing % is closed. Reopen it before deciding an expense dated in it.',
      v.incurred_on
      using errcode = '22023',
            hint = 'Approving or rejecting spend in a closed month would change a figure that was already reported.';
  end if;
  if p_decision in ('rejected','voided') and (v_note is null or char_length(v_note) < 5) then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;
  if p_decision = 'approved' then
    update public.expenses set status = 'approved', approved_by = auth.uid(), approved_at = now()
    where id = p_expense;
  elsif p_decision = 'rejected' then
    update public.expenses set status = 'rejected', rejected_by = auth.uid(), rejected_at = now(),
      rejection_reason = v_note
    where id = p_expense;
  else
    update public.expenses set status = 'voided', void_reason = v_note
    where id = p_expense;
  end if;
  perform public.write_audit(v.school_id, 'expense.' || p_decision, 'expense', p_expense::text,
    jsonb_build_object('amount', v.amount::text, 'recorded_by', v.recorded_by,
                       'decided_by', auth.uid(), 'reason', v_note));
  return jsonb_build_object('status', p_decision);
end $$;

revoke all on function public.decide_expense(uuid, text, text) from public, anon;
grant execute on function public.decide_expense(uuid, text, text) to authenticated;

-- ------------------------------------------------------------------- F4 ------
-- Correcting an approved expense is a different act from deciding a request, so it
-- is a different permission. It is irreversible, it says why, and it is refused to
-- whoever recorded the spend.
alter table public.expenses
  add column if not exists voided_by uuid references auth.users (id) on delete restrict,
  add column if not exists voided_at timestamptz;

-- Who and when, or the trail is a rumour -- the rule expenses_approval_complete
-- already imposes on approvals.
alter table public.expenses drop constraint if exists expenses_void_attribution;
alter table public.expenses
  add constraint expenses_void_attribution
    check (voided_by is null or (voided_at is not null and char_length(btrim(coalesce(void_reason, ''))) >= 5));

insert into public.permissions (key, module, description)
values ('finance.void_approved_expense', 'finance', 'Void an approved expense that is already in the books')
on conflict (key) do nothing;

-- The owner, and only the owner. Deliberately not derived from another permission:
-- the desk that approves spend must not also be able to erase it, or the second
-- signature means nothing.
insert into public.role_permissions (school_id, role_id, permission_id)
select r.school_id, r.id, p.id
  from public.roles r
  join public.permissions p on p.key = 'finance.void_approved_expense'
 where r.key = 'school_owner'
   and not exists (select 1 from public.role_permissions y
                    where y.role_id = r.id and y.school_id = r.school_id and y.permission_id = p.id);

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

  update public.expenses
     set status = 'voided',
         void_reason = v_reason,
         voided_by = auth.uid(),
         voided_at = now()
   where id = p_expense;

  perform public.write_audit(v.school_id, 'expense.voided_after_approval', 'expense', p_expense::text,
    jsonb_build_object('amount', v.amount::text, 'incurred_on', v.incurred_on,
                       'recorded_by', v.recorded_by, 'approved_by', v.approved_by,
                       'voided_by', auth.uid(), 'reason', v_reason));
  return jsonb_build_object('status', 'voided');
end $$;

revoke all on function public.void_approved_expense(uuid, text) from public, anon;
grant execute on function public.void_approved_expense(uuid, text) to authenticated;

-- The guard must permit exactly one transition out of approved, and nothing else.
-- Re-created with those clauses added; every other rule is unchanged.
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

  -- A rejected or voided expense is finished. An approved one may still be corrected
  -- to voided -- the path F4 was missing -- and to nothing else.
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

  -- A correction carries its signature, and it is never available to the recorder.
  if old.status = 'approved' and new.status = 'voided' then
    if not public.has_permission(new.school_id, 'finance.void_approved_expense') then
      raise exception 'You cannot correct an approved expense in this school' using errcode = '42501';
    end if;
    if new.recorded_by = auth.uid() then
      raise exception 'You cannot void an expense you recorded yourself' using errcode = '42501';
    end if;
  end if;

  return new;
end $$;

-- ------------------------------------------------------------------- F2 ------
-- Returning money is only honest about a charge the provider confirmed. Both the
-- request and the completion demand the evidence, not just the 'applied' path.
--
-- Both functions are byte-identical to their live definitions apart from the
-- block marked "F2:", so nothing about the 'applied' path or the audit payloads
-- moves in this migration.

create or replace function public.resolve_unmatched_payment(p_id uuid, p_resolution text, p_note text, p_payment_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_u public.unmatched_payments%rowtype; v_p public.payments%rowtype;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_resolution not in ('applied','refund_required','dismissed') then raise exception 'Invalid resolution' using errcode='22023'; end if;
  if char_length(btrim(coalesce(p_note,'')))<5 then raise exception 'A note of at least 5 characters is required' using errcode='22023'; end if;
  select * into v_u from public.unmatched_payments where id=p_id for update;
  if not found then raise exception 'Unmatched payment not found' using errcode='P0002'; end if;
  if v_u.status<>'pending_review' then raise exception 'Already resolved' using errcode='55000'; end if;
  if v_u.domain<>'school_fee' then raise exception 'Platform administrator workflow required' using errcode='42501'; end if;
  if not public.has_permission(v_u.school_id,'finance.record_payment') then raise exception 'Permission denied' using errcode='42501'; end if;
  -- F2: a refund is a statement about money the provider says it took. Without a
  -- confirmed amount and currency there is nothing to give back, and booking one
  -- moves cash out of the books on a guess. Measured before this fix: 20,000.00.
  if p_resolution='refund_required'
     and (v_u.evidence_status<>'provider_confirmed' or v_u.provider_amount is null or v_u.provider_currency is null) then
    raise exception 'Provider amount and currency are not verified' using errcode='22023',
      hint = 'A refund needs the provider''s confirmed amount. Record the charge with evidence first.';
  end if;
  if p_resolution='applied' then
    if v_u.evidence_status<>'provider_confirmed' or v_u.provider_amount is null or v_u.provider_currency is null then
      raise exception 'Provider amount and currency are not verified' using errcode='22023';
    end if;
    if p_payment_id is null then raise exception 'Provide the confirmed payment recorded for this charge' using errcode='22023'; end if;
    select * into v_p from public.payments where id=p_payment_id and school_id=v_u.school_id and status='confirmed' for update;
    if not found then raise exception 'Payment not found or not confirmed' using errcode='P0002'; end if;
    if v_p.amount<>v_u.provider_amount or btrim(v_p.currency)<>btrim(v_u.provider_currency) then raise exception 'Payment does not match verified provider evidence' using errcode='22023'; end if;
    if not exists(select 1 from public.payment_allocations a where a.school_id=v_u.school_id and a.payment_id=p_payment_id and a.invoice_id=v_u.invoice_id) then
      raise exception 'Payment does not belong to this invoice' using errcode='22023';
    end if;
    if exists(select 1 from public.unmatched_payments x where x.resolved_payment_id=p_payment_id and x.id<>p_id and x.status='applied') then
      raise exception 'Payment already used for another unmatched transaction' using errcode='22023';
    end if;
  end if;
  -- S2-062: applying a queue item is the moment the money is finally credited, so it is also
  -- the moment the gateway order can honestly say WHICH payment settled it. Before this, the
  -- order kept close_reason = 'closed_period_held_for_review' and payment_id = null forever, so
  -- every later replay of that order answered {status:'paid', payment_id:null} -- the amount
  -- was right and the reference was missing, which is what the refund path needs to reach
  -- real money. Measured: after resolve(...,'applied'), the order still had payment_id null.
  if p_resolution = 'applied' then
    update public.gateway_orders
       set payment_id = p_payment_id,
           close_reason = null,
           last_checked_at = now()
     where school_id = v_u.school_id and order_id = v_u.order_id and payment_id is null;
  end if;

  update public.unmatched_payments set status=p_resolution,resolved_by=auth.uid(),resolved_at=now(),resolution_note=btrim(p_note),
    resolved_payment_id=case when p_resolution='applied' then p_payment_id end where id=p_id;
  insert into public.unmatched_payment_resolutions(unmatched_id,resolution,note,payment_id,actor_id)
  values(p_id,p_resolution,btrim(p_note),case when p_resolution='applied' then p_payment_id end,auth.uid());
  perform public.write_audit(v_u.school_id,'payments.unmatched_resolved','unmatched_payments',p_id::text,
    jsonb_build_object('resolution',p_resolution,'domain',v_u.domain,'order',v_u.order_id,'evidence_status',v_u.evidence_status));
  return jsonb_build_object('status',p_resolution);
end $function$;

revoke all on function public.resolve_unmatched_payment(uuid, text, text, uuid) from public, anon;
grant execute on function public.resolve_unmatched_payment(uuid, text, text, uuid) to authenticated;

CREATE OR REPLACE FUNCTION public.complete_unmatched_refund(p_id uuid, p_provider_reference text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_u public.unmatched_payments%rowtype;
  v_ref text;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  select * into v_u from public.unmatched_payments where id = p_id for update;
  if not found then
    raise exception 'Unmatched payment not found' using errcode = 'P0002';
  end if;
  if v_u.domain <> 'school_fee' then
    raise exception 'Platform administrator workflow required' using errcode = '42501';
  end if;
  -- returning money is the headmaster's call, the same permission that signs a refund
  if not public.has_permission(v_u.school_id, 'finance.approve_refund') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if v_u.status <> 'refund_required' then
    raise exception 'This charge is not awaiting a refund (status %)', v_u.status
      using errcode = '55000';
  end if;
  if v_u.refunded_at is not null then
    raise exception 'This refund was already completed (%)', v_u.refund_reference
      using errcode = '55000';
  end if;
  -- F2: the last door. Even a row that reached refund_required before this rule
  -- existed must prove the provider confirmed the charge before money is recorded
  -- as going back.
  if v_u.evidence_status <> 'provider_confirmed'
     or v_u.provider_amount is null or v_u.provider_currency is null then
    raise exception 'Provider amount and currency are not verified' using errcode = '22023',
      hint = 'Refunding an unverified charge would pay out money the provider never confirmed.';
  end if;

  v_ref := nullif(btrim(coalesce(p_provider_reference, '')), '');
  if v_ref is null or char_length(v_ref) < 4 then
    raise exception 'The provider refund reference is required (at least 4 characters)'
      using errcode = '22023',
            hint = 'A refund means money was returned; record the M-Pesa or bank reference that proves it.';
  end if;

  update public.unmatched_payments
     set refund_reference = v_ref,
         refunded_at = now(),
         refunded_by = auth.uid(),
         refunded_amount = coalesce(refunded_amount, provider_amount, amount),
         resolution_note = left(coalesce(nullif(btrim(coalesce(p_note, '')), ''),
                                          resolution_note, 'refund completed'), 500)
   where id = p_id;

  insert into public.unmatched_payment_resolutions (unmatched_id, resolution, note, payment_id, actor_id)
  values (p_id, 'refund_completed',
          left('provider refund ' || v_ref || coalesce(' — ' || nullif(btrim(coalesce(p_note,'')), ''), ''), 500),
          null, auth.uid());

  perform public.write_audit(v_u.school_id, 'payments.unmatched_refunded', 'unmatched_payments', p_id::text,
    jsonb_build_object('provider_refund_reference', v_ref,
                       'amount', coalesce(v_u.provider_amount, v_u.amount)::text,
                       'currency', btrim(v_u.provider_currency::text),
                       'order', v_u.order_id));

  return jsonb_build_object('status', 'refund_required', 'refunded', true,
                            'provider_refund_reference', v_ref);
end
$function$;

revoke all on function public.complete_unmatched_refund(uuid, text, text) from public, anon;
grant execute on function public.complete_unmatched_refund(uuid, text, text) to authenticated;
