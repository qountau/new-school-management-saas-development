-- ============================================================================
-- Batch D (docs/SECURITY-ROLLOUT.md) — finance.
-- Expense voiding becomes a definer function (there is no audit trigger on the
-- expenses table, so the function writes the audit row itself).
-- Online-payment orders stay OFF until item 5: the online actions now call the
-- existing public.create_gateway_order() (balance-checked, format-correct)
-- instead of inserting raw SQL, and item 5's migration additionally gates that
-- function behind system_settings.online_payments_enabled.
-- ============================================================================

create or replace function public.void_expense(p_expense uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_school uuid;
begin
  if p_reason is null or char_length(btrim(p_reason)) < 5 then
    raise exception 'A void reason of at least 5 characters is required' using errcode = '22023';
  end if;
  select school_id into v_school from public.expenses where id = p_expense;
  if v_school is null then raise exception 'Expense not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v_school, 'finance.manage_expenses') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  update public.expenses
     set status = 'voided', void_reason = btrim(p_reason)
   where id = p_expense and school_id = v_school and status = 'recorded';
  if not found then
    raise exception 'Expense already voided' using errcode = '23514';
  end if;
  perform public.write_audit(v_school, 'expense.voided', 'expense', p_expense::text, '{}'::jsonb);
end $$;

revoke all on function public.void_expense(uuid, text) from public;
grant execute on function public.void_expense(uuid, text) to authenticated;
