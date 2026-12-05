-- Forward-only migration 71: a recipient's school membership must still be
-- active for reads and read-receipt updates. Preserve the active-link rule for
-- child-specific messages and the column-only UPDATE grant from migration 66.
drop policy notifications_select on public.notifications;
create policy notifications_select on public.notifications for select to authenticated using (
 user_id=auth.uid() and public.is_school_member(school_id) and (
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
create policy notifications_update on public.notifications for update to authenticated using (
 user_id=auth.uid() and public.is_school_member(school_id) and (
  kind<>'message' or exists(
   select 1 from public.message_outbox m
   join public.student_guardians sg on sg.school_id=m.school_id and sg.student_id=m.student_id and sg.guardian_id=m.guardian_id
   join public.guardians g on g.school_id=sg.school_id and g.id=sg.guardian_id
   where m.school_id=notifications.school_id and m.id=notifications.message_outbox_id
     and sg.active and g.user_id=auth.uid()
  )
 )
) with check (user_id=auth.uid() and public.is_school_member(school_id));
