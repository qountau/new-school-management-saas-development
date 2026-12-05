-- S2-037 — a plan in the catalogue must look like a product.
--
-- THE DEFECT
-- ----------
-- tests/db/quota-integrity.test.mjs created synthetic subscription_plans and only
-- removed one of the three. Measured on the shared development database: 45 leaked
-- rows, 13 of them is_active = true.
--
-- The consequence was not cosmetic. The two queries that render the plan catalogue
--     src/dal/platform.ts:60   and   src/dal/subscription.ts:26
-- are `select ... from public.subscription_plans where is_active order by sort_order`.
-- A synthetic row is inserted without sort_order, so it takes the column default 0 and
-- sorts AHEAD of every real plan. Measured before this fix, that query returned 24
-- rows: 21 were "Quota test / TZS 0.00 / 20 students" fixtures, and trial/standard/
-- growth sat at positions 21-23. A platform operator choosing a plan for a school was
-- being offered test rows first.
--
-- WHY A DATABASE GUARD AND NOT ONLY A TEST FIX
-- The test hook is fixed in this same change, but a test hook is a promise, not an
-- invariant. This migration makes the shape that caused the problem unwritable: an
-- ACTIVE plan priced at zero, sorting ahead of the catalogue, is not something the
-- platform can offer anyone, so the database refuses it.
--
-- WHAT IS DELIBERATELY NOT ENFORCED
-- A free plan is legitimate. The rule only applies to rows that BOTH price at zero AND
-- claim sort_order 0; a real free plan sets a real sort_order and passes. Nothing is
-- deleted, rewritten or deactivated by this migration — existing leaked rows are the
-- owner's data to clean, and a migration that silently deleted plan rows could remove a
-- plan a school is actually subscribed to. Only the NAME of a leaked row is reported, in
-- a notice, so it can be cleaned deliberately.
--
-- ROLLBACK
-- --------
-- Drop the trigger and its function. No table, column, index or row is touched, so
-- rollback is lossless.

create or replace function public.guard_plan_is_a_product() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- Only ACTIVE rows are offered. Inactive and retired plans are history.
  if new.is_active
     and coalesce(new.price_monthly, 0) = 0
     and coalesce(new.sort_order, 0) = 0 then
    raise exception
      'An active plan priced at zero must set an explicit sort_order (plan "%"). '
      'A zero-price plan at the default sort position sorts ahead of the catalogue, '
      'which is how synthetic test plans ended up offered to operators (S2-037).',
      new.key
      using errcode = '23514',
            hint = 'Set sort_order to the position this free plan should occupy, or set is_active = false while it is a fixture.';
  end if;
  return new;
end $$;

comment on function public.guard_plan_is_a_product() is
  'S2-037: refuses an ACTIVE, zero-priced plan at the default sort_order. A free plan is '
  'legitimate but must claim an explicit position; a leaked test fixture does not.';

revoke all on function public.guard_plan_is_a_product() from public, anon, authenticated;

drop trigger if exists guard_plan_is_a_product on public.subscription_plans;
create trigger guard_plan_is_a_product
  before insert or update of is_active, price_monthly, sort_order on public.subscription_plans
  for each row execute function public.guard_plan_is_a_product();

-- Report, do not touch. This names the residue already present so the owner can decide.
do $do$
declare
  v_count integer;
  v_names text;
begin
  select count(*), string_agg(key, ', ' order by key)
    into v_count, v_names
    from public.subscription_plans
   where is_active and coalesce(price_monthly, 0) = 0 and coalesce(sort_order, 0) = 0;

  if v_count > 0 then
    raise notice
      'S2-037: % active plan row(s) already have this shape and were NOT modified: %. '
      'They are offered to operators first. Clean them deliberately if they are test residue.',
      v_count, left(coalesce(v_names, ''), 400);
  end if;
end $do$;
