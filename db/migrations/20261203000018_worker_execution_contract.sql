-- Forward-only worker execution contract (migration 62).
-- Historical migrations are immutable; converge their post-isolation grants here.

do $$ begin
  if not exists(select 1 from pg_roles where rolname='sms_service') then
    create role sms_service nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
end $$;
do $$ begin
  execute format('grant sms_service to %I',current_user);
exception when duplicate_object then null;
end $$;

-- Scheduled billing/reminder automation is maintenance work. It receives only
-- entry-point execution, never direct table privileges.
revoke all on function public.run_auto_invoicing_tracked() from public,anon,authenticated,settlement_service,sms_service;
revoke all on function public.run_reminder_generation() from public,anon,authenticated,settlement_service,sms_service;
grant execute on function public.run_auto_invoicing_tracked() to maintenance_service;
grant execute on function public.run_reminder_generation() to maintenance_service;

-- SMS dispatch has a separate role so it cannot use storage-maintenance or
-- settlement capabilities. Queue tables remain inaccessible directly.
revoke all on function public.claim_sms_outbox(integer) from public,anon,authenticated,maintenance_service,settlement_service;
revoke all on function public.report_sms_delivery(uuid,boolean,text,text) from public,anon,authenticated,maintenance_service,settlement_service;
revoke all on function public.recover_stale_sms(integer,integer) from public,anon,authenticated,maintenance_service,settlement_service;
grant execute on function public.claim_sms_outbox(integer) to sms_service;
grant execute on function public.report_sms_delivery(uuid,boolean,text,text) to sms_service;
grant execute on function public.recover_stale_sms(integer,integer) to sms_service;

-- Owner setup delivery needs only the named recipient's display name and phone;
-- it does not receive SELECT on profiles or any school/student table.
create or replace function public.sms_setup_recipient(p_user uuid)
returns table(phone text,full_name text)
language sql security definer set search_path='' stable as $$
  select p.phone,p.full_name from public.profiles p where p.id=p_user
$$;
revoke all on function public.sms_setup_recipient(uuid) from public,anon,authenticated,maintenance_service,settlement_service;
grant execute on function public.sms_setup_recipient(uuid) to sms_service;

-- Settlement token cleanup is part of the existing settlement worker contract.
revoke all on function public.cleanup_settlement_tokens() from public,anon,authenticated,maintenance_service,sms_service;
grant execute on function public.cleanup_settlement_tokens() to settlement_service;

-- Explicitly preserve the existing reconciliation entry points and exclude the
-- other workers after the global SECURITY DEFINER PUBLIC revocation.
revoke all on function public.claim_platform_orders_for_reconciliation(integer,integer,interval) from public,anon,authenticated,maintenance_service,sms_service;
revoke all on function public.record_platform_reconcile_result(text,text,text,text) from public,anon,authenticated,maintenance_service,sms_service;
grant execute on function public.claim_platform_orders_for_reconciliation(integer,integer,interval) to settlement_service;
grant execute on function public.record_platform_reconcile_result(text,text,text,text) to settlement_service;
