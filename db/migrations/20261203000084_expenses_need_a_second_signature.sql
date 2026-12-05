-- ============================================================================
-- S2-069  AN EXPENSE IS NOT SPENDING UNTIL SOMEONE ELSE AGREES TO IT
--
-- Measured before this migration, as the role a browser session becomes:
--   accountant records an expense  -> status 'recorded', counted as spend immediately
--   nothing anywhere records who approved it, because nobody ever did
--   void_expense is SECURITY DEFINER and asks only for the caller's own permission, so the
--     accountant who spent the money could also void the evidence of it
-- The spender was the decider. There was no second pair of eyes anywhere in the table.
--
-- After this migration an expense is a REQUEST until a different person approves it:
--   (insert) -> pending
--   pending  -> approved  (finance.approve_expense, and never by the person who recorded it)
--   pending  -> rejected  (reason mandatory)
--   pending  -> voided    (reason mandatory)
-- Only 'approved' expenses count as spend.
--
-- Expenses that already existed are treated as approved: they are already in the books the
-- headmaster has been reading, and silently dropping that spend would rewrite history.
-- ============================================================================

-- -------------------------------------------------------------- the vocabulary --
alter table public.expenses drop constraint if exists expenses_status_check;

alter table public.expenses
  add column approved_by uuid references auth.users (id) on delete restrict,
  add column approved_at timestamptz,
  add column rejected_by uuid references auth.users (id) on delete restrict,
  add column rejected_at timestamptz,
  add column rejection_reason text;

-- Everything recorded before today is already in the books: it keeps counting.
update public.expenses
   set status = 'approved', approved_at = created_at
 where status = 'recorded';

alter table public.expenses
  add constraint expenses_status_check check (status in ('pending','approved','rejected','voided')),
  -- An approval must say who and when, or the audit trail is only a rumour.
  add constraint expenses_approval_complete
    check (status <> 'approved' or (approved_by is not null and approved_at is not null)),
  add constraint expenses_rejection_complete
    check (status <> 'rejected' or (rejected_by is not null and rejected_at is not null
                                    and char_length(btrim(coalesce(rejection_reason, ''))) >= 5)),
  add constraint expenses_void_complete
    check (status <> 'voided' or char_length(btrim(coalesce(void_reason, ''))) >= 5);

-- Inserting an expense is a request, not spending.
alter table public.expenses alter column status set default 'pending';

create index expenses_pending_idx on public.expenses (school_id, status) where status = 'pending';

-- ---------------------------------------------------------- the permission ------
insert into public.permissions (key, module, description)
values ('finance.approve_expense', 'finance', 'Approve or reject expenses recorded by others')
on conflict (key) do nothing;

-- A role that already holds BOTH spending jobs (record/manage expenses AND approve refunds)
-- is the headmaster/owner class. A pure accountant keeps manage_expenses and does NOT get
-- this, so they can record and cannot approve. The owner role owns everything.
insert into public.role_permissions (school_id, role_id, permission_id)
select distinct r.school_id, r.id, p.id
  from public.roles r
  join public.permissions p on p.key = 'finance.approve_expense'
 where (
         r.key = 'school_owner'
         or (r.key = 'headmaster'
             and exists (select 1
                           from public.role_permissions x
                           join public.permissions q on q.id = x.permission_id
                          where x.role_id = r.id and x.school_id = r.school_id
                            and q.key = 'finance.approve_refund'))
       )
   and not exists (select 1 from public.role_permissions y
                    where y.role_id = r.id and y.school_id = r.school_id
                      and y.permission_id = p.id);

-- ------------------------------------------------------- future schools ---------
-- Re-created verbatim from the live definition with one addition: the headmaster now also
-- receives approve_expense. Every other role's permission list is untouched.
CREATE OR REPLACE FUNCTION public.create_default_roles(p_school uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
        'finance.approve_refund','finance.approve_expense','results.view','results.approve','staff.view','staff.manage','announcements.manage',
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
end $function$;
revoke all on function public.create_default_roles(uuid) from public;

-- --------------------------------------------- what may change, and by whom ------
-- The old guard allowed exactly one transition: void it. Approval is now a second and a
-- third, and the money fields stay frozen exactly as before.
create or replace function public.expenses_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Expenses cannot be deleted; void them instead' using errcode = '42501';
  end if;

  -- Nothing about the spend itself may move once recorded.
  if (new.school_id, new.category_id, new.description, new.vendor, new.amount, new.currency,
      new.incurred_on, new.recorded_by, new.backdate_reason)
     is distinct from
     (old.school_id, old.category_id, old.description, old.vendor, old.amount, old.currency,
      old.incurred_on, old.recorded_by, old.backdate_reason) then
    raise exception 'A recorded expense cannot be edited; reject or void it instead' using errcode = '42501';
  end if;

  -- A decided expense is finished.
  if old.status in ('approved','rejected','voided') and new.status is distinct from old.status then
    raise exception 'A % expense is final', old.status using errcode = '42501';
  end if;

  if new.status is distinct from old.status and not (
       (old.status = 'pending' and new.status in ('approved','rejected','voided'))
     ) then
    raise exception 'A % expense cannot become %', old.status, new.status using errcode = '42501';
  end if;

  -- The decision columns move only together with a decision.
  if new.status is not distinct from old.status
     and ((new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at)
       or (new.rejected_by, new.rejected_at, new.rejection_reason)
          is distinct from (old.rejected_by, old.rejected_at, old.rejection_reason)) then
    raise exception 'Approval details change only by deciding the expense' using errcode = '42501';
  end if;

  return new;
end $$;

-- ------------------------------------------------ the deciding function --------
create or replace function public.decide_expense(p_expense uuid, p_decision text, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.expenses%rowtype;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_decision not in ('approved','rejected','voided') then
    raise exception 'A decision must be approved, rejected or voided' using errcode = '22023';
  end if;
  select * into v from public.expenses where id = p_expense for update;
  if not found then raise exception 'Expense not found' using errcode = 'P0002'; end if;
  if not public.has_permission(v.school_id, 'finance.approve_expense') then
    raise exception 'You cannot approve expenses in this school' using errcode = '42501';
  end if;
  -- Separation of duties: the person who recorded the spend does not bless it.
  if v.recorded_by = auth.uid() then
    raise exception 'You cannot decide an expense you recorded yourself' using errcode = '42501';
  end if;
  if v.status <> 'pending' then
    raise exception 'Only a pending expense can be decided (this one is %)', v.status using errcode = '55000';
  end if;
  if p_decision in ('rejected','voided') and (v_note is null or char_length(v_note) < 5) then
    raise exception 'A reason of at least 5 characters is required' using errcode = '22023';
  end if;

  if p_decision = 'approved' then
    update public.expenses set status = 'approved', approved_by = auth.uid(), approved_at = now()
     where id = p_expense;
  elsif p_decision = 'rejected' then
    update public.expenses set status = 'rejected', rejected_by = auth.uid(), rejected_at = now(),
                               rejection_reason = v_note
     where id = p_expense;
  else
    update public.expenses set status = 'voided', void_reason = v_note
     where id = p_expense;
  end if;

  perform public.write_audit(v.school_id, 'expense.' || p_decision, 'expense', p_expense::text,
    jsonb_build_object('amount', v.amount::text, 'recorded_by', v.recorded_by,
                       'decided_by', auth.uid(), 'reason', v_note));
  return jsonb_build_object('status', p_decision);
end $$;

revoke all on function public.decide_expense(uuid, text, text) from public, anon;
grant execute on function public.decide_expense(uuid, text, text) to authenticated;

-- --------------------------------------------------------------- void_expense --
-- Kept as its own entry point (the UI calls it), now routed through the same rule instead of
-- letting the recorder erase their own expense single-handedly.
create or replace function public.void_expense(p_expense uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.decide_expense(p_expense, 'voided', p_reason);
end $$;
revoke all on function public.void_expense(uuid, text) from public, anon;
grant execute on function public.void_expense(uuid, text) to authenticated;
