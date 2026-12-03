-- Forward-only migration 64: claim ownership and ambiguous SMS outcomes.
alter table public.message_outbox add column claim_token uuid;
alter table public.message_outbox add column delivery_started_at timestamptz;
alter table public.message_outbox drop constraint message_outbox_status_check;
alter table public.message_outbox add constraint message_outbox_status_check check(status in ('queued','processing','sent','failed','ambiguous'));

drop function public.claim_sms_outbox(integer);
create function public.claim_sms_outbox(p_max integer)
returns table(id uuid,school_id uuid,guardian_id uuid,student_id uuid,body text,created_at timestamptz,attempts integer,phone text,recipient_name text,claim_token uuid)
language plpgsql security definer set search_path='' as $$
begin
 return query update public.message_outbox m set status='processing',claimed_at=now(),delivery_started_at=null,attempts=m.attempts+1,claim_token=gen_random_uuid()
 where m.id in(select m2.id from public.message_outbox m2 where m2.status='queued' and m2.channel='sms' order by m2.created_at limit least(greatest(coalesce(p_max,50),1),500) for update skip locked)
 returning m.id,m.school_id,m.guardian_id,m.student_id,m.body,m.created_at,m.attempts,
 coalesce((select g.phone from public.guardians g where g.school_id=m.school_id and g.id=m.guardian_id),''),
 coalesce((select g.full_name from public.guardians g where g.school_id=m.school_id and g.id=m.guardian_id),'Recipient'),m.claim_token;
end $$;

create function public.begin_sms_delivery(p_id uuid,p_claim uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 update public.message_outbox set delivery_started_at=now() where id=p_id and claim_token=p_claim and status='processing' and delivery_started_at is null;
 return found;
end $$;

create function public.report_sms_delivery_owned(p_id uuid,p_claim uuid,p_outcome text,p_note text default null,p_provider_id text default null)
returns void language plpgsql security definer set search_path='' as $$
begin
 if p_outcome not in('sent','rejected','ambiguous') then raise exception 'Invalid SMS outcome' using errcode='22023'; end if;
 update public.message_outbox set status=case p_outcome when 'sent' then 'sent' when 'rejected' then 'failed' else 'ambiguous' end,
   sent_at=case when p_outcome='sent' then now() else sent_at end,
   error_note=case when p_outcome='sent' then null else left(coalesce(nullif(btrim(p_note),''),p_outcome),300) end,
   provider_message_id=coalesce(nullif(btrim(coalesce(p_provider_id,'')),''),provider_message_id),claim_token=null
 where id=p_id and claim_token=p_claim and status='processing';
 if not found then raise exception 'SMS claim is stale or already reported' using errcode='P0002'; end if;
end $$;

create or replace function public.recover_stale_sms(p_stale_minutes integer default 30,p_max_attempts integer default 3)
returns integer language plpgsql security definer set search_path='' as $$
declare v_n integer;
begin
 update public.message_outbox set
   status=case when delivery_started_at is not null then 'ambiguous' when attempts>=p_max_attempts then 'failed' else 'queued' end,
   error_note=case when delivery_started_at is not null then 'worker interrupted after provider attempt began' when attempts>=p_max_attempts then left(coalesce(error_note,'')||' | attempt cap reached',300) else error_note end,
   claimed_at=null,claim_token=null
 where status='processing' and claimed_at<now()-make_interval(mins=>p_stale_minutes);
 get diagnostics v_n=row_count;return v_n;
end $$;

revoke all on function public.report_sms_delivery(uuid,boolean,text,text) from public,anon,authenticated,maintenance_service,settlement_service,sms_service;
revoke all on function public.claim_sms_outbox(integer),public.begin_sms_delivery(uuid,uuid),public.report_sms_delivery_owned(uuid,uuid,text,text,text) from public,anon,authenticated,maintenance_service,settlement_service;
grant execute on function public.claim_sms_outbox(integer),public.begin_sms_delivery(uuid,uuid),public.report_sms_delivery_owned(uuid,uuid,text,text,text) to sms_service;
