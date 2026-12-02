-- Atomic upload quota reservations, retryable deletion lifecycle and resumable cleanup cursor.
create table public.upload_reservations(
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete restrict,
  student_id uuid,
  object_key text not null unique,
  file_name text not null check(char_length(file_name) between 1 and 200),
  doc_type text check(doc_type in ('birth_certificate','admission_form','previous_report','medical','photo','certificate','other')),
  expected_size integer not null check(expected_size between 1 and 10485760),
  expected_mime text not null check(expected_mime in ('application/pdf','image/jpeg','image/png')),
  expected_sha256 text not null check(expected_sha256 ~ '^[a-f0-9]{64}$'),
  status text not null default 'active' check(status in ('active','completed','released','expired')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  completed_at timestamptz,
  uploaded_file_id uuid,
  foreign key(school_id,student_id) references public.students(school_id,id) on delete cascade,
  check(object_key ~ ('^uploads/'||school_id::text||'/')),
  check((status='completed')=(completed_at is not null))
);
create index upload_reservations_quota_idx on public.upload_reservations(school_id,status,expires_at);
create index upload_reservations_user_rate_idx on public.upload_reservations(user_id,created_at desc);
alter table public.upload_reservations enable row level security;
create policy upload_reservations_own_select on public.upload_reservations for select to authenticated
using(user_id=auth.uid() and public.has_permission(school_id,'documents.manage'));
revoke all on public.upload_reservations from public,anon,authenticated;
grant select on public.upload_reservations to authenticated;

alter table public.uploaded_files
  add column deletion_status text not null default 'active',
  add column deletion_requested_at timestamptz,
  add column deletion_completed_at timestamptz,
  add column deletion_attempts integer not null default 0,
  add column deletion_last_error text;
alter table public.uploaded_files
  add constraint uploaded_files_deletion_status_chk check(deletion_status in ('active','pending','failed','deleted'));
create index uploaded_files_deletion_queue_idx on public.uploaded_files(deletion_status,deletion_requested_at) where deletion_status in ('pending','failed');
drop policy if exists uploaded_files_select on public.uploaded_files;
create policy uploaded_files_select on public.uploaded_files for select to authenticated using(
  deletion_status='active' and (public.has_permission(school_id,'documents.view') or
  (student_id is not null and (public.is_guardian_of(school_id,student_id) or public.is_own_student(school_id,student_id))))
);
create policy uploaded_files_update_delete_lifecycle on public.uploaded_files for update to authenticated
using(public.has_permission(school_id,'documents.manage')) with check(public.has_permission(school_id,'documents.manage'));
grant update on public.uploaded_files to authenticated;
drop trigger if exists audit_uploaded_files on public.uploaded_files;
create trigger audit_uploaded_files after insert or update or delete on public.uploaded_files
for each row execute function public.audit_row_change();

create or replace function public.reserve_file_upload(p_school uuid,p_key text,p_name text,p_mime text,p_size integer,p_sha text,p_student uuid,p_doc text)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_id uuid; v_used bigint; v_reserved bigint; v_recent integer;
begin
  if auth.uid() is null or not public.has_permission(p_school,'documents.manage') then raise exception 'Permission denied' using errcode='42501'; end if;
  if p_key !~ ('^uploads/'||p_school::text||'/') or p_size not between 1 and 10485760 or p_sha !~ '^[a-f0-9]{64}$' then raise exception 'Invalid upload reservation' using errcode='22023'; end if;
  perform 1 from public.schools where id=p_school for update;
  update public.upload_reservations set status='expired' where status='active' and expires_at<=now();
  select coalesce(sum(size_bytes),0) into v_used from public.uploaded_files where school_id=p_school and deletion_status<>'deleted';
  select coalesce(sum(expected_size),0) into v_reserved from public.upload_reservations where school_id=p_school and status='active' and expires_at>now();
  select count(*) into v_recent from public.upload_reservations where user_id=auth.uid() and created_at>now()-interval '1 hour';
  if v_used+v_reserved+p_size>5368709120 then raise exception 'School storage quota exceeded' using errcode='54000'; end if;
  if v_recent>=100 then raise exception 'Upload rate limit exceeded' using errcode='54000'; end if;
  insert into public.upload_reservations(school_id,user_id,student_id,object_key,file_name,doc_type,expected_size,expected_mime,expected_sha256,expires_at)
  values(p_school,auth.uid(),p_student,p_key,p_name,p_doc,p_size,p_mime,p_sha,now()+interval '10 minutes') returning id into v_id;
  return v_id;
end $$;

create or replace function public.release_file_upload(p_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  update public.upload_reservations set status='released' where id=p_id and user_id=auth.uid() and status='active'; return found;
end $$;

create or replace function public.complete_file_upload(p_id uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare v public.upload_reservations%rowtype; v_file uuid;
begin
  select * into v from public.upload_reservations where id=p_id for update;
  if not found or v.user_id<>auth.uid() or not public.has_permission(v.school_id,'documents.manage') then raise exception 'Upload reservation not found' using errcode='P0002'; end if;
  if v.status='completed' then return v.uploaded_file_id; end if;
  if v.status<>'active' or v.expires_at<=now() then raise exception 'Upload reservation expired' using errcode='55000'; end if;
  insert into public.uploaded_files(school_id,student_id,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,uploaded_by)
  values(v.school_id,v.student_id,v.doc_type,v.file_name,v.expected_mime,v.expected_size,v.expected_sha256,v.object_key,auth.uid()) returning id into v_file;
  update public.upload_reservations set status='completed',completed_at=now(),uploaded_file_id=v_file where id=p_id;
  return v_file;
end $$;

create or replace function public.request_file_deletion(p_school uuid,p_id uuid)
returns text language plpgsql security definer set search_path='' as $$
declare v_path text;
begin
  if auth.uid() is null or not public.has_permission(p_school,'documents.manage') then raise exception 'Permission denied' using errcode='42501'; end if;
  update public.uploaded_files set deletion_status=case when deletion_status='deleted' then 'deleted' else 'pending' end,
    deletion_requested_at=coalesce(deletion_requested_at,now()),deletion_last_error=null
  where school_id=p_school and id=p_id returning storage_path into v_path;
  return v_path;
end $$;
create or replace function public.finish_file_deletion(p_school uuid,p_id uuid,p_success boolean,p_error text default null)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or not public.has_permission(p_school,'documents.manage') then raise exception 'Permission denied' using errcode='42501'; end if;
  update public.uploaded_files set deletion_status=case when p_success then 'deleted' else 'failed' end,
    deletion_completed_at=case when p_success then now() end,deletion_attempts=deletion_attempts+1,
    deletion_last_error=case when p_success then null else left(coalesce(p_error,'storage-error'),100) end
  where school_id=p_school and id=p_id and deletion_status in ('pending','failed'); return found;
end $$;

revoke all on function public.reserve_file_upload(uuid,text,text,text,integer,text,uuid,text) from public,anon;
revoke all on function public.release_file_upload(uuid) from public,anon;
revoke all on function public.complete_file_upload(uuid) from public,anon;
revoke all on function public.request_file_deletion(uuid,uuid) from public,anon;
revoke all on function public.finish_file_deletion(uuid,uuid,boolean,text) from public,anon;
grant execute on function public.reserve_file_upload(uuid,text,text,text,integer,text,uuid,text),public.release_file_upload(uuid),public.complete_file_upload(uuid),public.request_file_deletion(uuid,uuid),public.finish_file_deletion(uuid,uuid,boolean,text) to authenticated;

create table public.storage_cleanup_cursors(
  job_name text primary key,
  continuation_token text,
  cycle_started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  pages_processed bigint not null default 0,
  objects_scanned bigint not null default 0
);
alter table public.storage_cleanup_cursors enable row level security;
revoke all on public.storage_cleanup_cursors from public,anon,authenticated;
grant select,insert,update,delete on public.storage_cleanup_cursors to maintenance_service;

create or replace function public.storage_referenced_paths(p_keys text[])
returns table(storage_path text) language sql security definer set search_path='' as $$
  select f.storage_path from public.uploaded_files f where f.storage_path=any(p_keys) and f.deletion_status<>'deleted'
$$;
create or replace function public.claim_file_deletions(p_limit integer default 20)
returns table(id uuid,school_id uuid,storage_path text) language sql security definer set search_path='' as $$
  with q as (
    select f.id from public.uploaded_files f where f.deletion_status in ('pending','failed')
      and f.deletion_attempts<10 order by f.deletion_requested_at nulls first for update skip locked limit least(greatest(p_limit,1),100)
  ), u as (
    update public.uploaded_files f set deletion_status='pending',deletion_attempts=deletion_attempts+1
    from q where f.id=q.id returning f.id,f.school_id,f.storage_path
  ) select * from u
$$;
create or replace function public.finish_file_deletion_worker(p_id uuid,p_success boolean,p_error text default null)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  update public.uploaded_files set deletion_status=case when p_success then 'deleted' else 'failed' end,
    deletion_completed_at=case when p_success then now() end,
    deletion_last_error=case when p_success then null else left(coalesce(p_error,'storage-error'),100) end
  where id=p_id and deletion_status='pending'; return found;
end $$;
revoke all on function public.storage_referenced_paths(text[]),public.claim_file_deletions(integer),public.finish_file_deletion_worker(uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.storage_referenced_paths(text[]),public.claim_file_deletions(integer),public.finish_file_deletion_worker(uuid,boolean,text) to maintenance_service;

create or replace function public.storage_cleanup_cursor(p_job text) returns text
language sql security definer set search_path='' stable as $$
  select continuation_token from public.storage_cleanup_cursors where job_name=p_job
$$;
create or replace function public.advance_storage_cleanup_cursor(p_job text,p_token text,p_scanned integer) returns void
language plpgsql security definer set search_path='' as $$
begin
  if p_scanned<0 or p_scanned>1000 then raise exception 'Invalid scan count' using errcode='22023'; end if;
  insert into public.storage_cleanup_cursors(job_name,continuation_token,pages_processed,objects_scanned)
  values(p_job,p_token,1,p_scanned) on conflict(job_name) do update
  set continuation_token=excluded.continuation_token,
      cycle_started_at=case when excluded.continuation_token is null then now() else public.storage_cleanup_cursors.cycle_started_at end,
      updated_at=now(),pages_processed=public.storage_cleanup_cursors.pages_processed+1,
      objects_scanned=public.storage_cleanup_cursors.objects_scanned+excluded.objects_scanned;
end $$;
revoke all on function public.storage_cleanup_cursor(text),public.advance_storage_cleanup_cursor(text,text,integer) from public,anon,authenticated;
grant execute on function public.storage_cleanup_cursor(text),public.advance_storage_cleanup_cursor(text,text,integer) to maintenance_service;
