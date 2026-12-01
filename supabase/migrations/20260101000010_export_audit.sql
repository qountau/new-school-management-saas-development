-- Exports of school data must leave an audit trail. Only callers who hold
-- reports.export (or the matching finance/student permission) can log one.
create or replace function public.log_export(p_school uuid, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not (public.has_permission(p_school, 'reports.export') or public.has_permission(p_school, 'finance.view')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  if p_kind !~ '^[a-z_]{3,40}$' then
    raise exception 'Invalid export kind' using errcode = '22023';
  end if;
  perform public.write_audit(p_school, 'export.csv', 'export', p_kind, '{}'::jsonb);
end $$;
revoke all on function public.log_export(uuid, text) from public;
grant execute on function public.log_export(uuid, text) to authenticated;
