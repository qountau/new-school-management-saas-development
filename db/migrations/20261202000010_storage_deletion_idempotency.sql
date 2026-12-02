-- A user deletion request may transition an active/failed object into the worker queue once.
-- Excluding pending/deleted rows prevents concurrent or repeated requests from issuing duplicate R2 DELETE calls.
create or replace function public.request_file_deletion(p_school uuid,p_id uuid)
returns text language plpgsql security definer set search_path='' as $$
declare v_path text;
begin
  if auth.uid() is null or not public.has_permission(p_school,'documents.manage') then
    raise exception 'Permission denied' using errcode='42501';
  end if;
  update public.uploaded_files
  set deletion_status='pending',deletion_requested_at=coalesce(deletion_requested_at,now()),deletion_last_error=null
  where school_id=p_school and id=p_id and deletion_status in ('active','failed')
  returning storage_path into v_path;
  return v_path;
end $$;
revoke all on function public.request_file_deletion(uuid,uuid) from public,anon;
grant execute on function public.request_file_deletion(uuid,uuid) to authenticated;
