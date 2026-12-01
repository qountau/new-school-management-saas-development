-- ============================================================================
-- SMS dispatch (item 6): make the message outbox a real queue.
--
-- send_message() only WRITES to message_outbox — nothing ever picked rows up
-- and sent them. This batch adds the delivery side:
--   * atomic claim: one dispatcher run takes 'queued' sms rows across schools,
--     marks them 'processing', and hands them to the app layer (which calls
--     Beem and reports back per recipient).
--   * report_sms_delivery(): records sent/failed + provider reference; failed
--     rows can be retried via reset_sms_dispatch() by an operator.
--   * monthly SMS usage (usage_counts) now counts 'sent' too, so the plan
--     quota in school_subscriptions is actually enforced against delivery,
--     not just queuing.
-- ============================================================================

alter table public.message_outbox add column if not exists claimed_at timestamptz;
alter table public.message_outbox add column if not exists delivered_to text;
alter table public.message_outbox add column if not exists provider_message_id text;
alter table public.message_outbox add column if not exists attempts int not null default 0;

alter table public.message_outbox drop constraint if exists message_outbox_status_check;
alter table public.message_outbox add constraint message_outbox_status_check
  check (status in ('queued', 'processing', 'sent', 'failed'));

create index if not exists message_outbox_dispatch_idx
  on public.message_outbox (status, created_at) where channel = 'sms';

-- Claim up to p_max queued SMS messages for dispatch. Returns one row per
-- claimed message with the recipient phone number. SECURITY DEFINER because
-- the dispatcher runs as a cron bearer, not as a school member; it bypasses
-- RLS deliberately but exposes only what a sender needs.
create or replace function public.claim_sms_outbox(p_max int)
returns table (id uuid, school_id uuid, guardian_id uuid, student_id uuid,
               body text, created_at timestamptz, attempts int, phone text, recipient_name text)
language plpgsql security definer set search_path = '' as $$
begin
  return query
    update public.message_outbox m
       set status = 'processing', claimed_at = now(), attempts = m.attempts + 1
     where m.id in (
       select m2.id from public.message_outbox m2
        where m2.status = 'queued' and m2.channel = 'sms'
        order by m2.created_at
        limit least(greatest(coalesce(p_max, 50), 1), 500)
        for update skip locked)
    returning m.id, m.school_id, m.guardian_id, m.student_id, m.body, m.created_at, m.attempts,
              coalesce((select g.phone from public.guardians g where g.school_id = m.school_id and g.id = m.guardian_id), ''),
              coalesce((select g.full_name from public.guardians g where g.school_id = m.school_id and g.id = m.guardian_id), 'Recipient');
end $$;

create or replace function public.report_sms_delivery(p_id uuid, p_ok boolean, p_note text default null, p_provider_id text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.message_outbox
     set status = case when p_ok then 'sent' else 'failed' end,
         sent_at = case when p_ok then now() else sent_at end,
         error_note = case when p_ok then null else left(btrim(coalesce(p_note, 'send failed')), 300) end,
         provider_message_id = coalesce(nullif(btrim(coalesce(p_provider_id, '')), ''), provider_message_id)
   where id = p_id and status = 'processing';
  if not found then
    raise exception 'Outbox message not claimed or already reported' using errcode = 'P0002';
  end if;
end $$;

-- Operator recovery: rows stuck in 'processing' (worker died mid-flight) go
-- back to 'queued'. Called by the dispatcher at the start of each run for
-- rows claimed longer than p_stale_minutes ago; capped attempts.
create or replace function public.recover_stale_sms(p_stale_minutes int default 30, p_max_attempts int default 3)
returns int language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  update public.message_outbox
     set status = case when attempts >= p_max_attempts then 'failed' else 'queued' end,
         error_note = case when attempts >= p_max_attempts then left(coalesce(error_note, '') || ' | attempt cap reached', 300) else error_note end,
         claimed_at = null
   where status = 'processing' and claimed_at < now() - (p_stale_minutes::text || ' minutes')::interval;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke all on function public.claim_sms_outbox(int) from public;
revoke all on function public.report_sms_delivery(uuid, boolean, text, text) from public;
revoke all on function public.recover_stale_sms(int, int) from public;

create or replace function public.usage_counts(p_school uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'students', (select count(*)::int from public.students where school_id = p_school and status = 'active'),
    'staff', (select count(*)::int from public.employees where school_id = p_school and status = 'active'),
    'sms', (select count(*)::int from public.message_outbox
             where school_id = p_school and channel = 'sms'
               and status in ('queued', 'processing', 'sent')
               and created_at >= date_trunc('month', current_date))
  );
$$;

-- The permission was created in batch 12 but no seeded role ever received it, so the
-- Messages screen could not be used by anyone except a school owner. Grant it to the
-- roles that already handle announcements/staff messaging.
create or replace function public.create_default_roles(p_school uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_role uuid;
begin
  for t in
    select * from (values
      ('school_owner', 'School Owner', 'Full control of the school account.', true, array['*']),
      ('headmaster', 'Headmaster / Headmistress', 'Runs the school day to day. Cannot change roles or school settings.', false, array[
        'students.view','students.create','students.update','students.archive','guardians.manage','documents.view','documents.manage',
        'attendance.view','attendance.record','attendance.correct','academics.view','academics.manage','finance.view',
        'finance.approve_refund','results.view','results.approve','staff.view','staff.manage','announcements.manage',
        'reports.view','reports.export','members.manage','audit.view','messages.send']),
      ('school_admin', 'School Administrator', 'Administration of students, staff and school records.', false, array[
        'students.view','students.create','students.update','students.archive','guardians.manage','documents.view','documents.manage',
        'attendance.view','attendance.record','academics.view','academics.manage','staff.view','staff.manage',
        'announcements.manage','reports.view','settings.manage','members.manage','messages.send']),
      ('academic_officer', 'Academic Officer', 'Academic structure, results and attendance oversight.', false, array[
        'students.view','attendance.view','attendance.correct','academics.view','academics.manage','results.view',
        'results.enter_marks','results.approve','announcements.manage','reports.view','messages.send']),
      ('teacher', 'Teacher', 'Records attendance and marks for assigned classes.', false, array[
        'students.view','attendance.view','attendance.record','academics.view','results.view','results.enter_marks']),
      ('accountant', 'Accountant / Bursar', 'Fees, payments, receipts and expenses.', false, array[
        'students.view','finance.view','finance.manage_fees','finance.record_payment','finance.manage_expenses',
        'reports.view','reports.export']),
      ('receptionist', 'Receptionist', 'Front desk: registers students and guardians.', false, array[
        'students.view','students.create','guardians.manage','attendance.view']),
      ('parent', 'Parent / Guardian', 'Portal access to linked children only (via guardian link, not permissions).', true, array[]::text[]),
      ('student', 'Student', 'Portal access to own record only (via student link, not permissions).', true, array[]::text[])
    ) as x(key, name, description, is_system, perms)
  loop
    insert into public.roles (school_id, key, name, description, is_system)
    values (p_school, t.key, t.name, t.description, t.is_system)
    returning id into v_role;

    insert into public.role_permissions (school_id, role_id, permission_id)
    select p_school, v_role, p.id
    from public.permissions p
    where '*' = any (t.perms) or p.key = any (t.perms);
  end loop;
end $$;
revoke all on function public.create_default_roles(uuid) from public;

insert into public.role_permissions (school_id, role_id, permission_id)
select r.school_id, r.id, p.id
from public.roles r
cross join public.permissions p
where p.key = 'messages.send'
  and r.key in ('headmaster', 'school_admin', 'academic_officer')
  and not exists (
    select 1 from public.role_permissions rp
    where rp.school_id = r.school_id and rp.role_id = r.id and rp.permission_id = p.id
  );
