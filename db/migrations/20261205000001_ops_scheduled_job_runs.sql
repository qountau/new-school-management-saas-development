-- Finding S5-11: five of the eight scheduled jobs leave no queryable evidence that they ran.
--
-- MEASURED before this migration: `ops_job_heartbeat()` unions three run tables that already
-- existed by accident of other features — retention_runs, storage_cleanup_runs, auto_invoice_runs.
-- The heartbeat therefore reported `status: "ok"` while the SMS dispatcher, the reminder sweep,
-- the platform reconciliation, the renewal sweep and the late-fee charge had not run for a week.
-- Cycle 1 fixed this exact class for the purge (S5-04, "a job that stops running was invisible")
-- and the fix stopped at the tables that happened to exist.
--
-- Those five jobs have no run table because their evidence is domain data: `reminder_log` rows,
-- `storage_objects` rows, checkout orders. Inferring liveness from domain data is a trap — a
-- reminder sweep that runs and finds nothing to send is healthy and writes no rows, so "no
-- evidence" is ambiguous between "did not run" and "had nothing to do". The distinction only
-- exists if the job says so itself.
--
-- One table, not five. Five bespoke run tables is how the gap happened in the first place: a new
-- job could be added and simply not have one, with nothing to notice. Here the job name is a
-- required column and the reader below enumerates every name, so a job that stops writing is
-- visible by comparison against the scheduler's own list.
--
-- This table holds NO tenant data by design and by CHECK: a job name, a timestamp, a status and a
-- bounded note. It must never become a per-school ledger — that is what the domain tables are for,
-- and a liveness table with a school_id in it is a privacy surface that no monitor needs.
create table if not exists public.ops_scheduled_job_runs (
  id bigint generated always as identity primary key,
  -- The vercel.json path segment for the job: 'sms', 'late-fees', 'platform-sync',
  -- 'platform-renewals', 'reminders'. Bounded so it stays a label, not a payload.
  job text not null check (job ~ '^[a-z][a-z0-9-]{1,40}$'),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  status text not null default 'running' check (status in ('running', 'ok', 'failed')),
  -- A short, non-disclosing summary: counts only. No SQL, no message bodies, no recipients.
  note text check (note is null or length(note) <= 200)
);

-- The only query shape the reader uses: latest row per job.
create index if not exists ops_scheduled_job_runs_recent_idx
  on public.ops_scheduled_job_runs (job, started_at desc, id desc);

comment on table public.ops_scheduled_job_runs is
  'Liveness only: which scheduled job ran, when, and whether it finished. Never tenant data.';

-- Same posture as the other run tables: the table is owned by the migration role, workers write
-- through the definer functions below, and nobody reads it directly.
revoke all on public.ops_scheduled_job_runs from public, anon, authenticated, maintenance_service;
revoke all on sequence public.ops_scheduled_job_runs_id_seq from public, anon, authenticated, maintenance_service;

-- ---------------------------------------------------------------------------
-- Marking a run. Two calls, because a job that crashes mid-flight must still be
-- visible as 'running' rather than absent: absence is indistinguishable from a
-- scheduler that never called us, which is the failure we are trying to see.
-- ---------------------------------------------------------------------------

create or replace function public.ops_job_run_started(p_job text)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id bigint;
begin
  -- The name is validated by the table's CHECK. A caller cannot reach another table here:
  -- there is no dynamic SQL and the only statement is an insert into this one.
  insert into public.ops_scheduled_job_runs (job, status)
  values (p_job, 'running')
  returning id into v_id;

  -- Keep the table from growing without bound. A liveness log only needs recent history, and an
  -- unbounded one is a slow leak that eventually becomes someone's outage.
  delete from public.ops_scheduled_job_runs
   where started_at < now() - interval '30 days';

  return v_id;
end;
$$;

create or replace function public.ops_job_run_finished(p_id bigint, p_status text, p_note text default null)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_status not in ('ok', 'failed') then
    raise exception 'ops_job_run_finished: status must be ok or failed' using errcode = '22023';
  end if;
  update public.ops_scheduled_job_runs
     set completed_at = now(), status = p_status, note = left(p_note, 200)
   where id = p_id and completed_at is null;
end;
$$;

revoke all on function public.ops_job_run_started(text) from public, anon, authenticated;
revoke all on function public.ops_job_run_finished(bigint, text, text) from public, anon, authenticated;
grant execute on function public.ops_job_run_started(text) to service_role;
grant execute on function public.ops_job_run_finished(bigint, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- The reader. Same contract as before — job, last_run_at, last_status — with
-- every scheduled job present, whether or not it has ever written a row.
-- ---------------------------------------------------------------------------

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
  union all
  -- Finding S5-11: the five jobs that had no liveness signal at all.
  select j.job,
         (select max(x.completed_at) from public.ops_scheduled_job_runs x
           where x.job = j.job and x.completed_at is not null),
         (select x.status from public.ops_scheduled_job_runs x
           where x.job = j.job order by x.started_at desc, x.id desc limit 1)
    from (values ('sms'), ('late-fees'), ('platform-sync'), ('platform-renewals'), ('reminders'))
      as j(job)
$$;

comment on function public.ops_job_heartbeat() is
  'Read-only last-run facts per scheduled job. Row-count, timestamp and status only: no tenant, recipient or configuration data.';

-- Unchanged: service_role alone. The HTTP layer decides what to expose, and that route is a
-- read-only aggregate of job names and timestamps.
revoke all on function public.ops_job_heartbeat() from public, anon, authenticated, maintenance_service;
grant execute on function public.ops_job_heartbeat() to service_role;
