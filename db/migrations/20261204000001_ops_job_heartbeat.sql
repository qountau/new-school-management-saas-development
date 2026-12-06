-- Finding C15-04: scheduled work that stops running has no observer inside the application.
--
-- The evidence already exists — retention_runs, storage_cleanup_runs and auto_invoice_runs
-- record every run — but nothing outside the worker can read it. MEASURED: maintenance_service
-- cannot SELECT any of the three tables (42501 "permission denied for table retention_runs");
-- the workers write through SECURITY DEFINER functions, and the tables are owned by postgres.
--
-- The obvious shortcut is wrong. Granting maintenance_service SELECT on the run tables widens
-- the role that performs irreversible purges, so a compromise of the purge path would also be a
-- read of the whole run history. Instead this defines one function that returns exactly the
-- three facts a monitor needs — job name, last finished run, last recorded status — and reads
-- nothing else. There is no job argument that can reach another table, and no caller-supplied
-- SQL: the union is fixed at definition time.
--
-- It is SECURITY DEFINER because the caller (the application's runtime role) has no business
-- reading the run tables directly, and it is granted to service_role alone. It is NOT executable
-- by anon or authenticated: the HTTP layer is what decides to expose the result, and that route
-- is a read-only aggregate of job names and timestamps.
create or replace function public.ops_job_heartbeat()
returns table (
  job text,
  last_run_at timestamptz,
  last_status text
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select 'retention'::text,
         (select max(r.completed_at) from public.retention_runs r where r.completed_at is not null),
         (select r.status from public.retention_runs r
           where r.completed_at is not null order by r.completed_at desc, r.id desc limit 1)
  union all
  select 'r2-cleanup'::text,
         (select max(s.completed_at) from public.storage_cleanup_runs s where s.completed_at is not null),
         (select s.status from public.storage_cleanup_runs s
           where s.completed_at is not null order by s.completed_at desc, s.id desc limit 1)
  union all
  select 'invoices'::text,
         (select max(a.ran_at) from public.auto_invoice_runs a),
         (select a.status from public.auto_invoice_runs a order by a.ran_at desc, a.id desc limit 1)
$$;

comment on function public.ops_job_heartbeat() is
  'Read-only last-run facts per scheduled job. Row-count, timestamp and status only: no tenant, recipient or configuration data.';

revoke all on function public.ops_job_heartbeat() from public, anon, authenticated;
grant execute on function public.ops_job_heartbeat() to service_role;
