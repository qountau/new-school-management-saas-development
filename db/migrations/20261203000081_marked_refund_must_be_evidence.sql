-- S2-063: "refund required" was a status, not a fact. Money left the school and nothing said so.
--
-- A parked charge has no payment row (`payment_id = null`), so the normal refund path
-- (`refund_payment` -> `reverse_payment`) cannot reach it: it needs a payment, and
-- `refund_payment(<unmatched id>)` answers P0002. The review queue's other option is
-- `refund_required`, which only flips the queue row:
--
--   resolve_unmatched_payment(id, 'refund_required', 'parent asked for a refund')
--     -> unmatched_payments.status = 'refund_required', resolved_at = now()
--     -> NO payment reversal, NO provider refund reference, NO record of money leaving
--
-- Measured: after that ACCEPTED call, `payment_reversals` had no row and the only trace was a
-- status label. If the refund is then completed in the M-Pesa app, the school's books never
-- show it — the queue row looks the same whether the money was actually returned or merely
-- intended to be.
--
-- Fix: marking "refund required" is a REQUEST, and completing it needs evidence.
--   1. A request records who asked and why, and does NOT claim the money moved.
--   2. `complete_unmatched_refund` records the provider reference and closes the request.
--   3. A parked charge that was refunded can then never be settled (S2-062 keys off the
--      queue status, which stays 'refund_required').
--
-- The status value is unchanged on purpose: existing rows, filters and the resolution
-- constraint all key off it, and 'refund_required' still means "this charge must go back".

alter table public.unmatched_payments
  add column if not exists refund_reference text,
  add column if not exists refunded_at timestamptz,
  add column if not exists refunded_by uuid references auth.users(id) on delete set null,
  add column if not exists refunded_amount numeric(14,2);

-- the request is only complete once the provider reference is recorded, and a reference cannot
-- exist without a completion time -- the same "all or nothing" shape the period table uses
alter table public.unmatched_payments
  drop constraint if exists unmatched_refund_completeness_chk;
alter table public.unmatched_payments
  add constraint unmatched_refund_completeness_chk check (
    (refund_reference is null and refunded_at is null and refunded_by is null and refunded_amount is null)
    or (refund_reference is not null and char_length(btrim(refund_reference)) >= 4
        and refunded_at is not null and refunded_by is not null and refunded_amount > 0)
  );

create or replace function public.complete_unmatched_refund(
  p_id uuid, p_provider_reference text, p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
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


-- The resolution log has a closed vocabulary; "refund completed" is a new, deliberate event in
-- that log (measured: inserting it failed 23514 until this was widened).
alter table public.unmatched_payment_resolutions
  drop constraint if exists unmatched_payment_resolutions_resolution_check;
alter table public.unmatched_payment_resolutions
  add constraint unmatched_payment_resolutions_resolution_check
  check (resolution = any (array['applied', 'refund_required', 'dismissed', 'refund_completed']));

-- Record on the request itself that it is a request: the audit row for a resolution used to be
-- indistinguishable from a completed refund.
create or replace function public.tg_unmatched_refund_requested()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $function$
begin
  if new.status = 'refund_required' and old.status = 'pending_review' then
    perform public.write_audit(new.school_id, 'payments.unmatched_refund_requested',
      'unmatched_payments', new.id::text,
      jsonb_build_object('order', new.order_id, 'amount', new.amount::text,
                         'requested_by', coalesce(auth.uid()::text, 'system')));
  end if;
  return null;
end
$function$;

revoke all on function public.tg_unmatched_refund_requested() from public;

drop trigger if exists unmatched_refund_requested on public.unmatched_payments;
create trigger unmatched_refund_requested
  after update of status on public.unmatched_payments
  for each row execute function public.tg_unmatched_refund_requested();
