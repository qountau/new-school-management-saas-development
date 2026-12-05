-- Retire the 'selcom' gateway provider identity.
--
-- WHY
-- ---
-- Selcom was replaced by AzamPay in 20261130000001_azampay_provider_switch.sql.
-- That migration rewrote historical rows from 'selcom' to 'azampay' and pointed
-- create_gateway_order() at a hardcoded 'azampay' literal, but it deliberately
-- left the CHECK constraint as provider IN ('selcom','azampay') so historical
-- identity could be restored (see 20261130000005_restore_historical_selcom.sql).
-- The result is a permitted-but-dead value: no code path can create a 'selcom'
-- row, and the owner does not want the provider referenced anywhere.
--
-- AUDIT BEFORE REMOVAL (measured, not assumed)
-- --------------------------------------------
--   gateway_orders where provider='selcom'        -> 0
--   gateway_orders where provider='azampay'       -> 0
--   payment_gateways distinct providers           -> none
--   application code referencing the provider     -> 0 (two comments neutralised
--                                                    in this change)
--   insert path for authenticated                 -> none; the table is SELECT-only
--                                                    for that role and every row is
--                                                    created by create_gateway_order()
--                                                    with an 'azampay' literal
--
-- So no data is rewritten and no behaviour changes: a value that could not be
-- written is simply no longer allowed. Existing rows are unaffected because there
-- are none; the constraint is only validated against live data, which is empty of
-- the retired value.
--
-- ORDERING / SAFETY
-- -----------------
-- The guard below refuses to run if ANY row still carries the retired identity.
-- That makes this migration safe on a database we have not measured: instead of a
-- failing constraint validation (or, worse, silently rewriting financial history),
-- it raises and stops so the owner can decide. Rewriting historical provider
-- identity is explicitly NOT something this migration does.
--
-- ROLLBACK
-- --------
-- Reverting = drop the tightened constraint and re-add provider IN ('selcom','azampay')
-- (exactly 20261130000005's definition, quoted below). No row, column or function is
-- touched, so rollback is lossless.

-- 1. Refuse to proceed if the retired identity is still present. This is the whole
--    safety property: we narrow the domain of a value only when that value is
--    provably absent, and we never rewrite it.
do $do$
declare
  v_count integer;
begin
  select count(*) into v_count from public.gateway_orders where provider = 'selcom';
  if v_count > 0 then
    raise exception
      'refusing to retire the selcom provider: % gateway_orders row(s) still carry it. Rewrite or archive that data deliberately first — this migration will not rewrite financial history.',
      v_count
      using errcode = 'P0001',
            hint = 'Rollback target if you need the old constraint back: CHECK (provider IN (''selcom'', ''azampay''))';
  end if;
end $do$;

-- 2. Narrow the domain to the only provider the system can actually use.
alter table public.gateway_orders
  drop constraint if exists gateway_orders_provider_check;

alter table public.gateway_orders
  add constraint gateway_orders_provider_check
  check (provider in ('azampay'));

comment on constraint gateway_orders_provider_check on public.gateway_orders is
  'AzamPay is the only gateway provider. The retired Selcom identity is no longer permitted; '
  'historical rows were audited as zero before this constraint was narrowed.';
