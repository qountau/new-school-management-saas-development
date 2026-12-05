-- S2-035 — one platform bank transfer must not be creditable twice.
--
-- THE DEFECT
-- ----------
-- public.record_platform_payment() is idempotent on the CALLER-SUPPLIED
-- p_idempotency_key, and nothing else. The reference the bank actually gives us
-- (p_provider_ref, coalesced with p_reference) had no uniqueness protection at
-- all -- the only unique index on the table was on idempotency_key.
--
-- Measured on a fully migrated database, in a rolled-back transaction: one
-- transfer reference, credited against two separately issued invoices, was
-- accepted twice. Two payments and two receipts for one movement of money.
--
-- A re-keyed retry really does happen: a timed-out request the operator submits
-- again, a double-click, two staff reconciling the same bank statement. The
-- idempotency key is generated per attempt, so it cannot see the duplicate.
-- The invoice-status guard that stops the obvious same-invoice case is
-- accidental, not designed: the first credit flips the invoice to 'paid', so
-- record_platform_payment() fails later with "Invoice not found". Issue a second
-- invoice, or credit a different period, and that guard is gone.
--
-- WHY THIS SHAPE
-- --------------
-- public.payments already solved this for school fees with
-- payments_unique_reference:
--
--   unique (school_id, method, lower(reference))
--   where reference is not null and method <> 'cash'
--
-- This migration mirrors that contract exactly rather than inventing a second
-- rule: normalised with lower() so case differences cannot slip a duplicate
-- through, scoped per school, per method, and -- deliberately -- NOT applied to
-- rows that carry no reference. Cash legitimately has no provider reference
-- (documented design decision), and two genuine cash payments of the same amount
-- must never be silently collapsed, so an unreferenced manual payment is left
-- unconstrained exactly as the school-level contract leaves it.
--
-- SAFETY / ORDERING
-- -----------------
-- The index is created only after verifying that no existing data already
-- violates it. If duplicates are found this raises and stops instead of failing
-- with an opaque constraint error, and the message names them so the owner can
-- decide how to reconcile real history. This migration never rewrites, merges or
-- deletes a payment.
--
-- ROLLBACK
-- --------
-- Lossless: drop the index. Nothing else is touched, so reverting restores the
-- previous (unprotected) behaviour exactly.

do $do$
declare
  v_dupes integer;
  v_example text;
begin
  select count(*), min(list)
    into v_dupes, v_example
    from (
      select lower(provider_reference) as ref, count(*) as n,
             string_agg(id::text || ' (' || received_on || ', ' || amount || ')', '; ') as list
        from public.platform_subscription_payments
       where provider_reference is not null
         and btrim(provider_reference) <> ''
         and method <> 'cash'
       group by school_id, method, lower(provider_reference)
      having count(*) > 1
    ) d;

  if v_dupes > 0 then
    raise exception
      'refusing to enforce platform payment reference uniqueness: % reference(s) are already duplicated. Resolve them deliberately first. Example: %',
      v_dupes, v_example
      using errcode = 'P0001',
            hint = 'This migration will not merge, delete or rewrite payment history.';
  end if;
end $do$;

create unique index if not exists platform_subscription_payments_unique_reference
  on public.platform_subscription_payments (school_id, method, lower(provider_reference))
  where provider_reference is not null
    and btrim(provider_reference) <> ''
    and method <> 'cash';

comment on index public.platform_subscription_payments_unique_reference is
  'S2-035: one provider reference per school and method, mirroring payments_unique_reference. '
  'Prevents the same bank transfer being credited against two invoices under different idempotency keys. '
  'Cash and unreferenced manual payments are intentionally unconstrained.';
