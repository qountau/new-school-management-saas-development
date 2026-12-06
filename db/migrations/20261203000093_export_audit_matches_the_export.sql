-- Section 4 (S4-04) — the export audit entry is gated on the permission for THAT export.
--
-- MEASURED BEFORE: log_export authorised on `has_permission(school,'reports.export') OR
-- has_permission(school,'finance.view')` and then accepted ANY kind matching
-- '^[a-z_]{3,40}$'. Two consequences:
--
--   * `log_export(school,'made_up_kind')` was ACCEPTED, so the audit trail could be filled
--     with export records for exports that do not exist — an audit trail that records
--     things that never happened is worse than no record, because it is trusted.
--   * the OR let a finance-only caller write a `students` export into the trail it is not
--     entitled to run. No system role has that mismatch today (measured: every role holding
--     finance.view also holds students.view), so this was latent, not live.
--
-- The kind is now matched to the permission the export route itself requires
-- (src/dal/reports.ts EXPORTS[kind].perm), so the route and the audit cannot disagree.
-- Anything outside the known table is refused with 22023.

create or replace function public.export_kind_permission(p_kind text)
returns text[] language sql immutable set search_path = '' as $$
  select case p_kind
    when 'students'  then array['students.view']
    when 'invoices'  then array['finance.view']
    when 'payments'  then array['finance.view']
    when 'balances'  then array['finance.view']
    else null
  end
$$;

revoke all on function public.export_kind_permission(text) from public;
grant execute on function public.export_kind_permission(text) to authenticated;

create or replace function public.log_export(p_school uuid, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_required text[];
begin
  if auth.uid() is null or not public.has_permission(p_school, 'reports.export') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  v_required := public.export_kind_permission(p_kind);
  if v_required is null then
    raise exception 'Invalid export kind' using errcode = '22023';
  end if;
  -- Every permission the export route requires must be held by the caller here too.
  if not (v_required <@ (select coalesce(array_agg(p.key), array[]::text[])
                           from public.membership_roles mr
                           join public.school_memberships m on m.id = mr.membership_id
                           join public.role_permissions rp on rp.role_id = mr.role_id
                           join public.permissions p on p.id = rp.permission_id
                          where m.user_id = auth.uid() and m.school_id = p_school and m.status = 'active')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  perform public.write_audit(p_school, 'export.csv', 'export', p_kind, '{}'::jsonb);
end $$;

revoke all on function public.log_export(uuid, text) from public;
grant execute on function public.log_export(uuid, text) to authenticated;
