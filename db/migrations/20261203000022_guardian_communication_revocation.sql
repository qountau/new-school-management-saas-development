-- Forward-only migration 66: bind student-specific communications to active guardian links.
alter table public.notifications add column message_outbox_id uuid;
alter table public.notifications add constraint notifications_message_outbox_fk
  foreign key (school_id,message_outbox_id) references public.message_outbox(school_id,id) on delete cascade;
create index notifications_message_outbox_idx on public.notifications(school_id,message_outbox_id) where message_outbox_id is not null;

-- Historical send_message() inserts share a transaction timestamp with their outbox row.
update public.notifications n set message_outbox_id=(
 select m.id from public.message_outbox m
 join public.guardians g on g.school_id=m.school_id and g.id=m.guardian_id
 where n.kind='message' and m.school_id=n.school_id and g.user_id=n.user_id
   and m.subject=n.title and left(m.body,500)=n.body and m.created_at=n.created_at
 order by m.id limit 1
) where n.kind='message' and n.message_outbox_id is null;

drop policy message_outbox_select on public.message_outbox;
create policy message_outbox_select on public.message_outbox for select to authenticated using (
 public.has_permission(school_id,'messages.send') or exists(
  select 1 from public.student_guardians sg
  join public.guardians g on g.school_id=sg.school_id and g.id=sg.guardian_id
  where sg.school_id=message_outbox.school_id and sg.student_id=message_outbox.student_id
    and sg.guardian_id=message_outbox.guardian_id and sg.active and g.user_id=auth.uid()
 )
);

drop policy notifications_select on public.notifications;
create policy notifications_select on public.notifications for select to authenticated using (
 user_id=auth.uid() and (
  kind<>'message' or exists(
   select 1 from public.message_outbox m
   join public.student_guardians sg on sg.school_id=m.school_id and sg.student_id=m.student_id and sg.guardian_id=m.guardian_id
   join public.guardians g on g.school_id=sg.school_id and g.id=sg.guardian_id
   where m.school_id=notifications.school_id and m.id=notifications.message_outbox_id
     and sg.active and g.user_id=auth.uid()
  )
 )
);
drop policy notifications_update on public.notifications;
create policy notifications_update on public.notifications for update to authenticated
 using (
  user_id=auth.uid() and (kind<>'message' or exists(
   select 1 from public.message_outbox m
   join public.student_guardians sg on sg.school_id=m.school_id and sg.student_id=m.student_id and sg.guardian_id=m.guardian_id
   join public.guardians g on g.school_id=sg.school_id and g.id=sg.guardian_id
   where m.school_id=notifications.school_id and m.id=notifications.message_outbox_id and sg.active and g.user_id=auth.uid()
  ))
 ) with check (user_id=auth.uid());

create or replace function public.send_message(p_school uuid,p_student uuid,p_subject text,p_body text,p_channel text default 'sms')
returns int language plpgsql security definer set search_path='' as $$
declare v_count int:=0;v_guardian record;v_outbox uuid;
begin
 if not public.has_permission(p_school,'messages.send') then raise exception 'Permission denied' using errcode='42501'; end if;
 if p_channel not in('sms','email') then raise exception 'Invalid channel' using errcode='22023'; end if;
 if char_length(btrim(coalesce(p_subject,'')))<2 or char_length(btrim(coalesce(p_body,'')))<2 then raise exception 'Subject and body are required' using errcode='22023'; end if;
 if not exists(select 1 from public.students where school_id=p_school and id=p_student) then raise exception 'Student not found' using errcode='P0002'; end if;
 for v_guardian in
  select sg.guardian_id,g.user_id from public.student_guardians sg
  join public.guardians g on g.school_id=sg.school_id and g.id=sg.guardian_id
  where sg.school_id=p_school and sg.student_id=p_student and sg.active
 loop
  insert into public.message_outbox(school_id,student_id,guardian_id,subject,body,channel,created_by)
  values(p_school,p_student,v_guardian.guardian_id,btrim(p_subject),btrim(p_body),p_channel,auth.uid()) returning id into v_outbox;
  v_count:=v_count+1;
  if v_guardian.user_id is not null then
   insert into public.notifications(school_id,user_id,kind,title,body,message_outbox_id)
   values(p_school,v_guardian.user_id,'message',btrim(p_subject),left(btrim(p_body),500),v_outbox);
  end if;
 end loop;
 if v_count=0 then raise exception 'The student has no active guardians recorded' using errcode='P0002'; end if;
 return v_count;
end $$;
revoke update on public.notifications from authenticated;
grant update(read_at) on public.notifications to authenticated;
revoke all on function public.send_message(uuid,uuid,text,text,text) from public,anon;
grant execute on function public.send_message(uuid,uuid,text,text,text) to authenticated;
