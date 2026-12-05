-- ============================================================================
-- S2-053 (High): the application's only refund button recorded a refund as if it
-- were an internal reversal — the gateway order stayed 'paid' and no provider
-- reference was stored.
--
-- THE DEFECT
-- ----------
-- There are two reversal entry points:
--
--   refund_payment(school, payment, provider_reference, reason)   <- strict
--   reverse_payment(school, payment, kind, reason)                <- lenient
--
-- The UI's refund form (src/app/(app)/finance/payments/[id]/page.tsx) asks for a
-- `kind` of 'reversal' or 'refund' plus a reason, and calls reverse_payment. It never
-- asks for a provider reference, because reverse_payment has no parameter for one.
--
-- `refund_payment` does three extra things the lenient path does not: it REQUIRES a
-- provider reference, it moves every settled gateway order to 'refunded', and it
-- audits the reference on the reversal.
--
-- Measured, on a parent's real online payment:
--
--   1. create_gateway_order 50000 -> issue_settlement_token -> settle  => order 'paid'
--   2. the school uses the ONLY refund form the UI offers: reverse_payment(..., 'refund', ...)
--
--   order status after the 'refund'   = paid        <- the money went back to the parent
--   close_reason                      = null
--   payment_reversals.kind            = refund
--   provider refund reference stored  = NO — only free text
--   orders in 'refunded' state        = 0
--
-- So an operator who selects "Refund to payer" gets the *reversal* treatment. Two
-- concrete harms, from opposite directions:
--
--   * WITH THE PARENT: the refund exists nowhere the provider can be reconciled
--     against. `refund_payment` exists precisely to keep that reference.
--   * AGAINST THE SCHOOL: a payment whose money has genuinely been returned stays
--     attached to a 'paid' order. `settle_verified_gateway_order` treats a 'refunded'
--     order as terminal and refuses to credit it again (S2-007), writing
--     `rejected_after_refund`. That guard can never fire here, because the order never
--     left 'paid'. The school's books show money it has given back.
--
-- WHY THE GUARD GOES IN THE PRIMITIVE
-- -----------------------------------
-- The same reasoning as S2-049: fixing the form alone leaves the state reachable by
-- any future caller. The invariant is "a refund is never recorded without proof of
-- where the money went", and it belongs where the state is created.
--
-- This does not break the existing lenient contract. A `kind = 'reversal'` (an entry
-- made in error, where no money moves) still needs no reference. Only `'refund'`
-- does — and `refund_payment` already enforces exactly that, so the two paths now
-- agree instead of one silently degrading the other.
--
-- Rollback/recovery: re-create the previous body. No data is rewritten.
-- ============================================================================

begin;

create or replace function public.reverse_payment(
  p_school uuid, p_payment uuid, p_kind text, p_reason text, p_provider_reference text DEFAULT NULL::text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_status text;
  v_ref text;
  v_orders integer := 0;
begin
  if not public.has_permission(p_school, 'finance.approve_refund') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind not in ('reversal', 'refund') then raise exception 'Invalid kind' using errcode = '22023'; end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;

  -- S2-053: money leaving the school must be traceable to the provider transaction
  -- that returned it. A reversal (entered in error) moves no money and needs none.
  v_ref := nullif(btrim(coalesce(p_provider_reference, '')), '');
  if p_kind = 'refund' then
    if v_ref is null or char_length(v_ref) < 4 then
      raise exception 'A refund requires the provider refund reference (at least 4 characters)'
        using errcode = '22023',
              hint = 'Choosing "Refund to payer" means money was returned; record the M-Pesa/bank reference. Use "Reversal" for an entry made in error.';
    end if;
  end if;

  select status into v_status from public.payments where school_id = p_school and id = p_payment for update;
  if v_status is null then raise exception 'Payment not found' using errcode = 'P0002'; end if;
  if v_status = 'reversed' then raise exception 'Payment is already reversed' using errcode = '22023'; end if;

  update public.payments set status = 'reversed' where school_id = p_school and id = p_payment;
  insert into public.payment_reversals (school_id, payment_id, kind, reason, reversed_by)
  values (p_school, p_payment, p_kind,
          left(case when v_ref is null then btrim(p_reason)
                    else btrim(p_reason) || ' [provider refund: ' || v_ref || ']' end, 300),
          auth.uid());

  -- S2-053: a refund closes the gateway orders this payment settled, exactly as
  -- refund_payment does. Leaving them 'paid' both hides the refund from the provider
  -- statement and disables the S2-007 revival guard, which keys off 'refunded'.
  if p_kind = 'refund' then
    update public.gateway_orders
       set status = 'refunded',
           last_checked_at = now(),
           close_reason = left('refunded: ' || coalesce(v_ref, '') || ' — ' || btrim(p_reason), 300)
     where school_id = p_school and payment_id = p_payment and status = 'paid';
    get diagnostics v_orders = row_count;

    perform public.write_audit(p_school, 'payments.refunded', 'payments', p_payment::text,
      jsonb_build_object('provider_refund_reference', v_ref, 'orders_moved_to_refunded', v_orders));
  end if;

  return jsonb_build_object('payment_status', 'reversed', 'kind', p_kind,
                            'orders_refunded', v_orders, 'provider_refund_reference', v_ref);
end
$function$;

-- `refund_payment` delegates to reverse_payment. It called the four-argument form, which
-- this migration drops, so it must now pass the reference through explicitly. Fixing the
-- delegation also removes the string-stitching hack it needed before ("[provider refund:
-- ...]"), which was the only way to carry the reference through a function that had no
-- parameter for it.
create or replace function public.refund_payment(
  p_school uuid, p_payment uuid, p_provider_reference text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
begin
  -- reverse_payment already enforces the permission, the reference and the reason, and
  -- now also closes the settled gateway orders and audits the reference (S2-053). Keeping
  -- one implementation means the two entry points cannot drift apart again -- precisely
  -- the defect this migration fixes.
  return public.reverse_payment(p_school, p_payment, 'refund', p_reason, p_provider_reference);
end
$function$;

revoke all on function public.refund_payment(uuid, uuid, text, text) from public;
grant execute on function public.refund_payment(uuid, uuid, text, text) to authenticated;

-- Recreating a function grants EXECUTE to PUBLIC by default; 000045's invariant is that
-- nothing in public is PUBLIC-executable.
revoke all on function public.reverse_payment(uuid, uuid, text, text, text) from public;
grant execute on function public.reverse_payment(uuid, uuid, text, text, text) to authenticated;

-- The old three-argument form is now redundant AND dangerous: its refund branch is the
-- unguarded one. Drop it so no caller can keep using it by omitting the reference.
drop function if exists public.reverse_payment(uuid, uuid, text, text);

-- Fail closed if the surface is not what this migration intends.
do $$
begin
  if to_regprocedure('public.reverse_payment(uuid,uuid,text,text)') is not null then
    raise exception 'the unguarded three-argument reverse_payment still exists (S2-053)' using errcode = '42501';
  end if;
  if not has_function_privilege('authenticated', 'public.reverse_payment(uuid,uuid,text,text,text)', 'EXECUTE') then
    raise exception 'authenticated lost reverse_payment; an office could no longer reverse an entry (S2-053)'
      using errcode = '42501';
  end if;
  if exists (select 1 from pg_proc p, aclexplode(p.proacl) a
              where p.oid = 'public.reverse_payment(uuid,uuid,text,text,text)'::regprocedure
                and a.grantee = 0) then
    raise exception 'reverse_payment became PUBLIC-executable (S2-053)' using errcode = '42501';
  end if;
end
$$;

commit;
