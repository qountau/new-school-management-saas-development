-- S2-043 — a school's currency can be changed after invoices exist, and every existing
-- invoice silently becomes unpayable.
--
-- THE DEFECT
-- ----------
-- Currency is DERIVED, never supplied. Every money-writing function reads the school's
-- currency at call time and stamps it onto the row:
--     select currency into v_currency from public.school_settings where school_id = p_school;
-- and the ledger views carry that same column forward:
--     public.invoice_balances.currency, public.installment_status.currency.
--
-- But nothing makes the setting immutable once money exists. `authenticated` holds a
-- COLUMN-LEVEL UPDATE grant on school_settings.currency
--     grant update (currency, admission_number_prefix, date_format,
--                   student_portal_enabled, default_language, timezone)
--     on public.school_settings to authenticated;
-- and RLS permits the row (`school_settings_update` using has_permission(school_id,
-- 'settings.manage')). So a school owner — a legitimate, permissions-satisfying user,
-- with no privilege escalation — can change TZS to USD by issuing an UPDATE.
--
-- MEASURED CONSEQUENCE
-- --------------------
-- School on TZS, one issued invoice for 100000.00 TZS. Owner sets the currency to USD.
-- Then a full-amount payment is attempted through record_payment:
--
--     school currency = USD; invoice currency = TZS
--     record_payment's currency filter (USD) matches 0 invoice(s)
--     record_payment full-amount attempt:
--       FAILED -> 22023: Payment exceeds the outstanding balance by 100000.00
--
-- Two things are wrong with that outcome, and the second is the worse one:
--
--  1. The invoice is unpayable. record_payment requires `b.currency = v_currency`, and
--     nothing rewrites historical rows (correctly — invoices_guard and payments_guard
--     refuse to let an issued invoice's currency or a confirmed payment's currency
--     change). So every existing invoice is orphaned from the payment path forever.
--
--  2. The error is actively misleading. The balance IS the full 100000.00; the payment
--     does not exceed it. The message says the opposite of the truth, so the person who
--     hits it will look at the wrong thing (the invoice, the amount, the student) and
--     never at the setting they changed an hour earlier.
--
-- This is the S2-041 class again: the system does the per-tenant-correct thing and then
-- reports something else.
--
-- WHY REFUSE RATHER THAN CONVERT
-- ------------------------------
-- Converting would have to rewrite invoices, payments, receipts, gateway orders,
-- installment rows, expenses and platform invoices that are already issued and, in the
-- hosted product, already reconciled against provider statements. That is a data
-- migration with an exchange rate at its centre; inventing one here would fabricate
-- financial values, which this audit must never do. So the setting becomes immutable
-- once it is load-bearing, and the owner is told exactly what to do instead.
--
-- WHY A REVOKE ALONE IS NOT ENOUGH
-- --------------------------------
-- Revoking the column privilege would block the owner but also block any legitimate
-- future path that needs it, and it would not stop a definer-rights function or an
-- operator connection. The guard belongs where the invariant is: a mutation trigger
-- on the table, which holds for every caller including definer functions.
--
-- THE FIX
-- -------
-- guard_school_currency_changes() BEFORE UPDATE on public.school_settings:
--   * if the currency is not actually changing, do nothing (the vast majority of
--     settings saves, including update_school_settings which never touches currency);
--   * if it is changing and ANY money record exists for the school, raise 42501 with a
--     hint naming the exact remedy — reverse/void outstanding documents, or open a new
--     school record — because silently letting it through is what caused the defect;
--   * if the school has no money records at all, allow it: a brand-new school that has
--     not yet billed anyone must be able to pick its currency, and that is the normal
--     onboarding path.
--
-- The "any money record" test deliberately counts BOTH directions of history, not just
-- open documents: a reversed payment is still a value denominated in the old currency,
-- and so is a voided invoice. Changing the currency while those exist rewrites the
-- meaning of rows that are append-only by design.
--
-- Deliberately NOT done here: no row is rewritten, no setting is "corrected", and
-- existing orphaned data (if any) is only REPORTED in a notice so the owner can decide.
-- A migration that silently rewrote currencies would be the worst possible outcome.
--
-- Rollback: drop the trigger and its function. No table, column, grant or row is
-- touched, so rollback is lossless and restores the previous (permissive) behaviour.

create or replace function public.guard_school_currency_changes() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_invoices int;
  v_payments int;
  v_other int;
begin
  -- Nothing to check. This is the overwhelmingly common case: update_school_settings()
  -- never writes this column, so ordinary settings saves pass through untouched.
  if new.currency is not distinct from old.currency then
    return new;
  end if;

  select count(*) into v_invoices from public.invoices where school_id = new.school_id;
  select count(*) into v_payments from public.payments where school_id = new.school_id;
  select count(*) into v_other
    from public.expenses where school_id = new.school_id;

  if v_invoices = 0 and v_payments = 0 and v_other = 0 then
    -- A school that has never billed, collected or spent anything may choose freely.
    return new;
  end if;

  raise exception
    'The school currency cannot be changed from % to %: this school already has % '
    'invoice(s), % payment(s) and % expense(s) denominated in %. Those rows are '
    'append-only, so the change would leave every one of them unpayable and '
    'unreconcilable (S2-043).',
    old.currency, new.currency, v_invoices, v_payments, v_other, old.currency
    using errcode = '42501',
          hint = 'Reverse or void the outstanding documents first if the currency was '
                 'set up wrongly and nothing has been reconciled, or start a new school '
                 'record for the new currency. Existing rows are never rewritten.';
  return new;
end $$;

comment on function public.guard_school_currency_changes() is
  'S2-043: refuses a school currency change once any invoice, payment or expense '
  'exists in the old currency. Currency is derived and stamped onto append-only money '
  'rows, so changing it later orphans every one of them from the payment path.';

revoke all on function public.guard_school_currency_changes() from public, anon, authenticated;

drop trigger if exists guard_school_currency_changes on public.school_settings;
create trigger guard_school_currency_changes
  before update of currency on public.school_settings
  for each row execute function public.guard_school_currency_changes();

-- Report, do not touch. Any school already sitting in the broken state is named so the
-- owner can decide what to do with it; this migration repairs nothing silently.
do $do$
declare
  v_count int;
  v_names text;
begin
  select count(*), string_agg(s.name, ', ' order by s.name)
    into v_count, v_names
    from public.school_settings ss
    join public.schools s on s.id = ss.school_id
   where exists (select 1 from public.invoices i
                  where i.school_id = ss.school_id and i.currency <> ss.currency)
      or exists (select 1 from public.payments p
                  where p.school_id = ss.school_id and p.currency <> ss.currency);

  if v_count > 0 then
    raise notice
      'S2-043: % school(s) already hold money rows in a currency that differs from '
      'their current setting and were NOT modified: %. Their outstanding invoices are '
      'not reachable by record_payment until this is resolved deliberately.',
      v_count, left(coalesce(v_names, ''), 400);
  end if;
end $do$;
