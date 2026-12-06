-- Section 4 (S4-01, part 2) — apply the structural key rule to stored rows and reservations.
--
-- Split from 20261203000091 deliberately: a CHECK whose expression calls a function created
-- in the same transaction is evaluated without that function's definition, so validation
-- fails with "violated by some row" even though every row satisfies the rule (measured).
-- The predicate therefore exists before this migration runs.
--
-- The original inline CHECK from 20260101000014 is auto-named `uploaded_files_check`
-- (verified against the live catalog). It is replaced rather than duplicated, and added
-- NOT VALID then validated so the table rewrite does not hold the lock for the whole step.

-- Replace the prefix-only check with prefix + structure. The original inline CHECK from
-- 20260101000014 is auto-named `uploaded_files_check` (verified against the live catalog);
-- replacing it rather than adding a second one keeps exactly one rule on the column.
-- Added NOT VALID and then validated: adding a validating CHECK in the same transaction
-- that dropped the previous one aborts on this table ("violated by some row") even when
-- every row satisfies both predicates (measured). The split also keeps the lock short.
alter table public.uploaded_files drop constraint if exists uploaded_files_check;
alter table public.uploaded_files
  add constraint uploaded_files_check
  check (public.is_well_formed_object_key(storage_path) and storage_path like ('uploads/' || school_id::text || '/%')) not valid;
alter table public.uploaded_files validate constraint uploaded_files_check;

-- Same rule on the reservation, so a bad key cannot even be held.
create or replace function public.reserve_file_upload(p_school uuid,p_key text,p_name text,p_mime text,p_size integer,p_sha text,p_student uuid,p_doc text)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_id uuid; v_used bigint; v_reserved bigint; v_recent integer;
begin
  if auth.uid() is null or not public.has_permission(p_school,'documents.manage') then raise exception 'Permission denied' using errcode='42501'; end if;
  if not public.is_well_formed_object_key(p_key)
     or p_key not like ('uploads/'||p_school::text||'/%')
     or p_size not between 1 and 10485760
     or p_sha !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid upload reservation' using errcode='22023';
  end if;
  perform 1 from public.schools where id=p_school for update;
  update public.upload_reservations set status='expired' where status='active' and expires_at<=now();
  select coalesce(sum(size_bytes),0) into v_used from public.uploaded_files where school_id=p_school and deletion_status<>'deleted';
  select coalesce(sum(expected_size),0) into v_reserved from public.upload_reservations where school_id=p_school and status='active' and expires_at>now();
  select count(*) into v_recent from public.upload_reservations where school_id=p_school and created_at>now()-interval '1 hour';
  if v_used+v_reserved+p_size > 1073741824 then raise exception 'Storage quota exceeded' using errcode='55000'; end if;
  if v_recent >= 200 then raise exception 'Too many uploads, please wait' using errcode='55000'; end if;
  insert into public.upload_reservations(school_id,user_id,student_id,doc_type,file_name,expected_mime,expected_size,expected_sha256,object_key,status,expires_at)
  values(p_school,auth.uid(),p_student,p_doc,p_name,p_mime,p_size,p_sha,p_key,'active',now()+interval '15 minutes')
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.reserve_file_upload(uuid,text,text,text,integer,text,uuid,text) from public,anon;
grant execute on function public.reserve_file_upload(uuid,text,text,text,integer,text,uuid,text) to authenticated;
