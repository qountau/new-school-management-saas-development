-- Forward-only migration 73: authorize before examining the target exam.
create or replace function public.set_exam_status(p_school uuid, p_exam uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_now text;
begin
  if not (public.has_permission(p_school, 'results.enter_marks') or public.has_permission(p_school, 'results.approve')) then
    raise exception 'Permission denied' using errcode = '42501';
  end if;
  select status into v_now from public.exams where school_id = p_school and id = p_exam for update;
  if v_now is null then raise exception 'Exam not found' using errcode = 'P0002'; end if;
  if p_status = v_now then raise exception 'The exam is already %', v_now using errcode = '22023'; end if;

  if p_status = 'pending' and v_now = 'draft' then
    if not public.has_permission(p_school, 'results.enter_marks') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
  elsif p_status = 'approved' and v_now = 'pending' then
    if not public.has_permission(p_school, 'results.approve') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
    if not exists (select 1 from public.exam_results r where r.school_id = p_school and r.exam_id = p_exam and r.is_current) then
      raise exception 'The exam has no marks to approve' using errcode = '55006';
    end if;
  elsif p_status = 'published' and v_now = 'approved' then
    if not public.has_permission(p_school, 'results.approve') then
      raise exception 'Permission denied' using errcode = '42501';
    end if;
  else
    raise exception 'An exam cannot move from % to %', v_now, p_status using errcode = '55006';
  end if;

  update public.exams set status = p_status where school_id = p_school and id = p_exam;
  perform public.write_audit(p_school, 'exam.status_changed', 'exams', p_exam::text, jsonb_build_object('new_status', p_status));
end $$;
revoke all on function public.set_exam_status(uuid,uuid,text) from public,anon;
grant execute on function public.set_exam_status(uuid,uuid,text) to authenticated;
