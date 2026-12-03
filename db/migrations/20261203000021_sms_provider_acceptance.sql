-- Forward-only migration 65: represent provider acceptance separately from handset delivery.
alter table public.message_outbox drop constraint message_outbox_status_check;
alter table public.message_outbox add constraint message_outbox_status_check
  check(status in ('queued','processing','accepted','sent','failed','ambiguous'));

create or replace function public.report_sms_delivery_owned(p_id uuid,p_claim uuid,p_outcome text,p_note text default null,p_provider_id text default null)
returns void language plpgsql security definer set search_path='' as $$
begin
 if p_outcome not in('accepted','sent','rejected','ambiguous') then raise exception 'Invalid SMS outcome' using errcode='22023'; end if;
 update public.message_outbox set
   status=case p_outcome when 'accepted' then 'accepted' when 'sent' then 'accepted' when 'rejected' then 'failed' else 'ambiguous' end,
   sent_at=case when p_outcome in('accepted','sent') then now() else sent_at end,
   error_note=case when p_outcome in('accepted','sent') then null else left(coalesce(nullif(btrim(p_note),''),p_outcome),300) end,
   provider_message_id=coalesce(nullif(btrim(coalesce(p_provider_id,'')),''),provider_message_id),claim_token=null
 where id=p_id and claim_token=p_claim and status='processing';
 if not found then raise exception 'SMS claim is stale or already reported' using errcode='P0002'; end if;
end $$;

create or replace function public.usage_counts(p_school uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'students',(select count(*)::int from public.students where school_id=p_school and status='active'),
  'staff',(select count(*)::int from public.employees where school_id=p_school and status='active'),
  'sms',(select count(*)::int from public.message_outbox where school_id=p_school and channel='sms' and status in('queued','processing','accepted','sent') and created_at>=date_trunc('month',current_date))
 );
$$;

comment on column public.message_outbox.status is 'SMS accepted means provider API acceptance only; sent is retained for non-SMS legacy records and does not establish handset delivery.';
comment on column public.message_outbox.sent_at is 'For SMS, provider acceptance timestamp; not evidence of handset delivery.';
revoke all on function public.report_sms_delivery_owned(uuid,uuid,text,text,text) from public,anon,authenticated,maintenance_service,settlement_service;
grant execute on function public.report_sms_delivery_owned(uuid,uuid,text,text,text) to sms_service;
