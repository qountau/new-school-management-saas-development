-- Forward-only migration 69: revalidate child-specific SMS at claim and delivery start.
-- A provider request already started cannot be recalled. The delivery-start
-- transaction is the authorization linearization point against link revocation.
create or replace function public.claim_sms_outbox(p_max integer)
returns table(id uuid,school_id uuid,guardian_id uuid,student_id uuid,body text,created_at timestamptz,attempts integer,phone text,recipient_name text,claim_token uuid)
language plpgsql security definer set search_path='' as $$
begin
 return query update public.message_outbox m set status='processing',claimed_at=now(),delivery_started_at=null,attempts=m.attempts+1,claim_token=gen_random_uuid()
 where m.id in(
  select m2.id from public.message_outbox m2
  where m2.status='queued' and m2.channel='sms'
    and (m2.student_id is null or m2.guardian_id is null or exists (
      select 1 from public.student_guardians sg where sg.school_id=m2.school_id
        and sg.student_id=m2.student_id and sg.guardian_id=m2.guardian_id and sg.active
    ))
  order by m2.created_at limit least(greatest(coalesce(p_max,50),1),500) for update skip locked
 )
 returning m.id,m.school_id,m.guardian_id,m.student_id,m.body,m.created_at,m.attempts,
 coalesce((select g.phone from public.guardians g where g.school_id=m.school_id and g.id=m.guardian_id),''),
 coalesce((select g.full_name from public.guardians g where g.school_id=m.school_id and g.id=m.guardian_id),'Recipient'),m.claim_token;
end $$;

create or replace function public.begin_sms_delivery(p_id uuid,p_claim uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare v_school uuid; v_student uuid; v_guardian uuid; v_active boolean;
begin
 select school_id,student_id,guardian_id into v_school,v_student,v_guardian
 from public.message_outbox where id=p_id and claim_token=p_claim and status='processing' and delivery_started_at is null for update;
 if not found then return false; end if;
 if v_student is not null and v_guardian is not null then
  -- Lock the link so a concurrent revocation either commits before this check
  -- or waits until this transaction's decision is committed.
  select active into v_active from public.student_guardians
   where school_id=v_school and student_id=v_student and guardian_id=v_guardian for share;
  if not coalesce(v_active,false) then
   update public.message_outbox set status='failed',error_note='Guardian link is inactive',claim_token=null
    where id=p_id and claim_token=p_claim and status='processing';
   return false;
  end if;
 end if;
 update public.message_outbox set delivery_started_at=now()
  where id=p_id and claim_token=p_claim and status='processing' and delivery_started_at is null;
 return found;
end $$;
revoke all on function public.claim_sms_outbox(integer),public.begin_sms_delivery(uuid,uuid) from public,anon,authenticated,maintenance_service,settlement_service;
grant execute on function public.claim_sms_outbox(integer),public.begin_sms_delivery(uuid,uuid) to sms_service;
