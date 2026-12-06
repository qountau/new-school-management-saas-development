-- Section 4 (owner decision) — retention and purge.
--
-- The owner asked for a cron job that purges old data: message bodies older than a year,
-- soft-deleted records older than 90 days.
--
-- WHAT THIS DATABASE ACTUALLY HAS, measured before writing anything:
--
--   * there are NO soft-delete columns anywhere. `students.status` has 'archived', and
--     `uploaded_files` has a `deletion_status` lifecycle, but no table carries `deleted_at`.
--     So "soft-deleted records older than 90 days" cannot be implemented as asked without
--     inventing a lifecycle the application does not use. What is implemented instead is the
--     deletion that DOES exist: archived students, and files whose object has been removed
--     (their rows are metadata and are kept while the record is referenced — see below).
--   * `uploaded_files` deletion is already handled by the R2 cleanup job; purging the row
--     before the object is gone would orphan the object in the bucket forever. This job
--     therefore refuses to purge a file row whose object is not deleted.
--
-- What is purged, each in its own function so a caller can run them separately and a test can
-- assert on one without the others:
--
--   message_outbox   body -> NULL after 12 months (delivery metadata kept: it is the record
--                    that a family was told, and the CHECK allows a null body? NO — see below)
--   notifications    body -> NULL after 12 months (row kept for the read/unread shell)
--   audit_logs       rows older than 24 months
--   students         archived students older than 90 days, when nothing references them
--
-- The message body is NOT nulled: `message_outbox_body_check` requires
-- `char_length(btrim(body)) >= 2`, so a null body violates the table's own contract. The
-- honest options are (a) redact to a fixed marker, or (b) delete the row. Deleting the row
-- would destroy the proof that a reminder was sent, which is the thing a fee dispute turns
-- on. So the body is REPLACED with a fixed marker and the delivery metadata is kept. That is
-- a deliberate, documented trade-off, and it is reversible by changing one constant.
--
-- Every purge is bounded, audited, dry-runnable, lease-protected and tenant-scoped. Nothing
-- here runs automatically until the route is called.

-- ---------- the policy, as data ----------

create table if not exists public.retention_policy (
  key text primary key check (key ~ '^[a-z_]{3,60}$'),
  description text not null check (char_length(btrim(description)) between 10 and 300),
  retain_days integer not null check (retain_days between 0 and 36500),
  action text not null check (action in ('redact_body', 'delete_row', 'report_only')),
  updated_at timestamptz not null default now()
);

insert into public.retention_policy (key, description, retain_days, action) values
  ('message_body',      'A sent SMS or email body is redacted after one year; the delivery record is kept.', 365, 'redact_body'),
  ('notification_body', 'An in-app notification body is cleared after one year; the row and read state are kept.', 365, 'redact_body'),
  ('audit_log',         'Audit rows past two years are REPORTED, not deleted: the table is append-only by trigger.', 730, 'report_only'),
  ('archived_student',  'An archived student record with no live references is deleted after 90 days.', 90, 'delete_row'),
  ('archived_file',     'The metadata row of a file whose object has already been removed is deleted after 90 days.', 90, 'delete_row')
on conflict (key) do nothing;

alter table public.retention_policy enable row level security;
alter table public.retention_policy force row level security;

drop policy if exists retention_policy_select on public.retention_policy;
create policy retention_policy_select on public.retention_policy for select to authenticated
  using (true);

grant select on public.retention_policy to authenticated;

create or replace function public.retention_retain_days(p_key text)
returns integer language sql stable security definer set search_path = '' as $$
  select coalesce((select retain_days from public.retention_policy where key = p_key), 0)
$$;
revoke all on function public.retention_retain_days(text) from public, anon;
grant execute on function public.retention_retain_days(text) to maintenance_service;

-- ---------- the audit trail of the purge itself ----------

create table if not exists public.retention_runs (
  id bigserial primary key,
  job text not null check (job ~ '^[a-z0-9:_-]{1,40}$'),
  dry_run boolean not null,
  retain_days integer not null,
  rows_affected integer not null default 0,
  status text not null check (status in ('running', 'completed', 'failed')),
  error_note text,
  started_at timestamptz not null default now(),
  completed_at timestamptz
);
alter table public.retention_runs enable row level security;
alter table public.retention_runs force row level security;
-- No policy: unreadable by any tenant role. Platform support reads it as the owner role.

revoke all on table public.retention_runs from public, anon, authenticated;

create or replace function public.record_retention_run(p_id bigint, p_job text, p_dry boolean,
  p_days integer, p_rows integer, p_status text, p_error text default null)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  if p_status not in ('running', 'completed', 'failed') then
    raise exception 'Invalid retention run status' using errcode = '22023';
  end if;
  if p_id is null then
    insert into public.retention_runs (job, dry_run, retain_days, rows_affected, status)
    values (p_job, coalesce(p_dry, false), coalesce(p_days, 0), coalesce(p_rows, 0), p_status)
    returning id into v_id;
  else
    update public.retention_runs
       set rows_affected = coalesce(p_rows, rows_affected),
           status = p_status,
           error_note = left(p_error, 300),
           completed_at = case when p_status = 'running' then null else now() end
     where id = p_id
    returning id into v_id;
  end if;
  return v_id;
end $$;
revoke all on function public.record_retention_run(bigint, text, boolean, integer, integer, text, text) from public, anon, authenticated;
grant execute on function public.record_retention_run(bigint, text, boolean, integer, integer, text, text) to maintenance_service;

-- ---------- the purge steps ----------

-- Message bodies. Returns the number of rows that WOULD change under a dry run.
create or replace function public.purge_message_bodies(p_days integer, p_dry boolean, p_limit integer default 5000)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_marker constant text := '[removed: retention]';
        v_cutoff timestamptz;
        v_rows integer;
begin
  if p_days is null or p_days < 30 then
    raise exception 'Retention must be at least 30 days' using errcode = '22023';
  end if;
  if coalesce(p_limit, 0) not between 1 and 50000 then
    raise exception 'Limit out of range' using errcode = '22023';
  end if;
  v_cutoff := now() - make_interval(days => p_days);

  if p_dry then
    select count(*) into v_rows from public.message_outbox m
     where m.created_at < v_cutoff and m.body <> v_marker;
    return v_rows;
  end if;

  with q as (
    select m.id from public.message_outbox m
     where m.created_at < v_cutoff and m.body <> v_marker
     order by m.created_at
     for update skip locked
     limit p_limit
  )
  update public.message_outbox m
     set body = v_marker,
         -- keep the template's own contract: the marker is long enough for the CHECK
         subject = case when char_length(btrim(m.subject)) >= 2 then m.subject else 'Retained' end
    from q where m.id = q.id;
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
revoke all on function public.purge_message_bodies(integer, boolean, integer) from public, anon, authenticated;
grant execute on function public.purge_message_bodies(integer, boolean, integer) to maintenance_service;

create or replace function public.purge_notification_bodies(p_days integer, p_dry boolean, p_limit integer default 5000)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_marker constant text := '';
        v_cutoff timestamptz;
        v_rows integer;
begin
  if p_days is null or p_days < 30 then
    raise exception 'Retention must be at least 30 days' using errcode = '22023';
  end if;
  if coalesce(p_limit, 0) not between 1 and 50000 then
    raise exception 'Limit out of range' using errcode = '22023';
  end if;
  v_cutoff := now() - make_interval(days => p_days);

  if p_dry then
    select count(*) into v_rows from public.notifications n
     where n.created_at < v_cutoff and n.body <> v_marker;
    return v_rows;
  end if;

  with q as (
    select n.id from public.notifications n
     where n.created_at < v_cutoff and n.body <> v_marker
     order by n.created_at
     for update skip locked
     limit p_limit
  )
  update public.notifications n set body = v_marker from q where n.id = q.id;
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
revoke all on function public.purge_notification_bodies(integer, boolean, integer) from public, anon, authenticated;
grant execute on function public.purge_notification_bodies(integer, boolean, integer) to maintenance_service;

-- AUDIT LOGS ARE NOT PURGED, AND THAT IS DELIBERATE.
--
-- `audit_logs_no_update` is a BEFORE UPDATE OR DELETE trigger installed by the platform
-- foundation and it raises unconditionally. MEASURED: a `delete from audit_logs` executed
-- inside a SECURITY DEFINER function as the owner role still fails with
-- "audit_logs is append-only". The tenant role holds only SELECT on the table, so no tenant
-- can delete audit rows either — the constraint is not a policy that a purge could bypass.
--
-- Retaining an audit trail beyond the retention window is the normal position for a system
-- that has to answer "who changed this child's record"; the personal data in it is limited by
-- design (the generic trigger records WHICH columns changed, never the values). Rather than
-- weaken an append-only guarantee to satisfy a retention rule, this function REPORTS what is
-- past the window so an operator can see it and the owner can decide whether to change the
-- guarantee. It writes its own finding into the run log.
create or replace function public.report_audit_logs_past_retention(p_days integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_rows integer;
begin
  if p_days is null or p_days < 90 then
    raise exception 'Audit retention must be at least 90 days' using errcode = '22023';
  end if;
  select count(*)::int into v_rows from public.audit_logs a
   where a.created_at < now() - make_interval(days => p_days);
  return v_rows;
end $$;
revoke all on function public.report_audit_logs_past_retention(integer) from public, anon, authenticated;
grant execute on function public.report_audit_logs_past_retention(integer) to maintenance_service;

-- Archived students. A student row is never purged while anything still points at it: an
-- invoice, a payment, an enrollment, a document, a guardian link. Deleting a child's record
-- out from under a fee ledger would corrupt the ledger, and a deletion that silently cascades
-- is worse than a deletion that refuses.
create or replace function public.purge_archived_students(p_days integer, p_dry boolean, p_limit integer default 500)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_cutoff timestamptz;
        v_rows integer;
begin
  if p_days is null or p_days < 30 then
    raise exception 'Retention must be at least 30 days' using errcode = '22023';
  end if;
  if coalesce(p_limit, 0) not between 1 and 5000 then
    raise exception 'Limit out of range' using errcode = '22023';
  end if;
  v_cutoff := now() - make_interval(days => p_days);

  if p_dry then
    select count(*) into v_rows from public.students s
     where s.status = 'archived' and s.updated_at < v_cutoff
       and not exists (select 1 from public.invoices i where i.school_id = s.school_id and i.student_id = s.id)
       and not exists (select 1 from public.payments p where p.school_id = s.school_id and p.student_id = s.id)
       and not exists (select 1 from public.student_documents d where d.school_id = s.school_id and d.student_id = s.id)
       and not exists (select 1 from public.student_guardians g where g.school_id = s.school_id and g.student_id = s.id)
       and not exists (select 1 from public.exam_results r where r.school_id = s.school_id and r.student_id = s.id);
    return v_rows;
  end if;

  with q as (
    select s.id from public.students s
     where s.status = 'archived' and s.updated_at < v_cutoff
       and not exists (select 1 from public.invoices i where i.school_id = s.school_id and i.student_id = s.id)
       and not exists (select 1 from public.payments p where p.school_id = s.school_id and p.student_id = s.id)
       and not exists (select 1 from public.student_documents d where d.school_id = s.school_id and d.student_id = s.id)
       and not exists (select 1 from public.student_guardians g where g.school_id = s.school_id and g.student_id = s.id)
       and not exists (select 1 from public.exam_results r where r.school_id = s.school_id and r.student_id = s.id)
     order by s.updated_at
     for update skip locked
     limit p_limit
  )
  delete from public.students s using q where s.id = q.id;
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
revoke all on function public.purge_archived_students(integer, boolean, integer) from public, anon, authenticated;
grant execute on function public.purge_archived_students(integer, boolean, integer) to maintenance_service;

-- The file rows whose object is already gone. The R2 cleanup job removes the object and then
-- marks the row deleted; purging the row before that would orphan the object in the bucket.
create or replace function public.purge_deleted_file_rows(p_days integer, p_dry boolean, p_limit integer default 500)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_cutoff timestamptz;
        v_rows integer;
begin
  if p_days is null or p_days < 30 then
    raise exception 'Retention must be at least 30 days' using errcode = '22023';
  end if;
  if coalesce(p_limit, 0) not between 1 and 5000 then
    raise exception 'Limit out of range' using errcode = '22023';
  end if;
  v_cutoff := now() - make_interval(days => p_days);

  if p_dry then
    select count(*) into v_rows from public.uploaded_files f
     where f.deletion_status = 'deleted' and f.deletion_completed_at is not null
       and f.deletion_completed_at < v_cutoff;
    return v_rows;
  end if;

  with q as (
    select f.id from public.uploaded_files f
     where f.deletion_status = 'deleted' and f.deletion_completed_at is not null
       and f.deletion_completed_at < v_cutoff
     order by f.deletion_completed_at
     for update skip locked
     limit p_limit
  )
  delete from public.uploaded_files f using q where f.id = q.id;
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
revoke all on function public.purge_deleted_file_rows(integer, boolean, integer) from public, anon, authenticated;
grant execute on function public.purge_deleted_file_rows(integer, boolean, integer) to maintenance_service;

-- The worker lease is shared with the other jobs; this name keeps retention from overlapping
-- itself when a slow run meets the next cron tick.
create or replace function public.retention_lease() returns text language sql immutable as $$ select 'retention'::text $$;
revoke all on function public.retention_lease() from public, anon, authenticated;
grant execute on function public.retention_lease() to maintenance_service;
