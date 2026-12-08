-- ============================================================================
-- The forged signature
--
-- Found by Sweep 2 (tests/audit/sweep-2-forged-authors.mjs), measured on the live database:
--
--   A school admin could INSERT into `students` and `admissions` a row whose `created_by`
--   named the school OWNER. The row read back signed by someone who never wrote it, and once
--   written it is indistinguishable from a genuine row. The same was true of an UPDATE that
--   re-signed an existing row.
--
--   `students.students_insert` checks only `has_permission(school_id, 'students.create')`.
--   `admissions` is a single ALL policy checking `students.create`. Neither looks at
--   `created_by`, so the column was a client-chosen value. `exams` pinned it on INSERT, but
--   swept its UPDATE policy left it free, so an exam could be re-signed after the fact.
--
-- The rule this migration enforces, once, for every authorship column:
--
--   1. On INSERT the row records the session (auth.uid()) when the client names nobody, which
--      is what the app does. A client MAY name a different person in created_by: that is how a
--      front-desk officer records the colleague who took the admission, and how a fixture
--      attributes a row. Attribution at creation is not impersonation.
--   2. On UPDATE the original signature is immutable, so a row cannot be re-signed after the
--      fact — the operation that would launder a record into someone else's name.
--      Some columns mean "provisioned FOR this person" rather than "written BY this session" —
--      schools.created_by is set by platform_create_school to the new owner while the caller is
--      the platform admin. Those columns are guarded on UPDATE only ('update_only'), so a
--      re-sign after the fact is still refused. MEASURED: guarding schools.created_by on INSERT
--      broke school provisioning outright (42501 inside platform_create_school).
--   `updated_by` (and its siblings) may only ever be set to the caller: it means "who is
--   saving this right now", which has exactly one true answer.
--
-- This is the same rule `keep_report_remark_author()` applies to report remarks, generalised.
-- The row-level policies are left alone: the policy answers "may you write this row", the
-- trigger answers "may you sign it", and the second question was never being asked.
-- ============================================================================

create or replace function public.enforce_signature_integrity() returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
declare
  v_caller   uuid := auth.uid();
  v_col      text := tg_argv[0];
  v_kind     text := tg_argv[1];          -- 'immutable' | 'current'
  v_new      uuid := (to_jsonb(new) ->> v_col)::uuid;
  v_old      uuid;
begin
  -- No session (migrations, backfills, service-role jobs): nothing to forge, nothing to prove.
  if v_caller is null then
    if tg_op = 'UPDATE' and v_kind = 'immutable' then
      v_old := (to_jsonb(old) ->> v_col)::uuid;
      new := jsonb_populate_record(new, jsonb_build_object(v_col, v_old));
    end if;
    return new;
  end if;

  if tg_op = 'INSERT' then
    if v_kind = 'update_only' then
      return new;                          -- the insert is the provisioning path, not a claim
    end if;
    if v_new is null then
      -- The app never sends the column: the session is the author.
      new := jsonb_populate_record(new, jsonb_build_object(v_col, v_caller));
    end if;
    return new;
  end if;

  -- UPDATE
  v_old := (to_jsonb(old) ->> v_col)::uuid;
  -- 'update_only' means the insert path is a provisioning path; a later write must still not
  -- re-sign the row, so it is immutable from the update side.
  if v_kind in ('immutable', 'update_only') then
    -- The original author is fixed at creation, whoever is saving the row now.
    new := jsonb_populate_record(new, jsonb_build_object(v_col, v_old));
  elsif v_new is not null and v_new <> v_caller then
    -- `updated_by` is not a field to fill in; it is the person saving.
    raise exception 'The % column records who acted and cannot name someone else', v_col
      using errcode = '42501';
  end if;
  return new;
end;
$fn$;

-- A trigger function is never called by a client. Without this it inherits PUBLIC execute from
-- PostgreSQL's default and the structural audit fails it (measured: R10-01 cases 2 and 3).
revoke all on function public.enforce_signature_integrity() from public, anon, authenticated;

comment on function public.enforce_signature_integrity() is
  'Sweep 2: an authorship column is set from the session and cannot be re-signed. Arguments: (column, kind) where kind is immutable (created_by) or current (updated_by).';

-- ---------------------------------------------------------------------------
-- Attach it everywhere a signature exists on a table a client can write.
-- Columns that record a DECISION (approved_by, voided_by, rejected_by, refunded_by) keep
-- their own function-specific rules and are handled in the next migration; only the plain
-- authorship columns are wired here.
-- ---------------------------------------------------------------------------
do $$
declare
  -- table => columns, and the kind each one is
  spec jsonb := jsonb_build_object(
    'students',                      jsonb_build_object('created_by', 'immutable'),
    'admissions',                    jsonb_build_object('created_by', 'immutable'),
    'announcements',                 jsonb_build_object('created_by', 'immutable', 'updated_by', 'current'),
    'exams',                         jsonb_build_object('created_by', 'immutable', 'updated_by', 'current'),
    'expenses',                      jsonb_build_object('recorded_by', 'immutable'),
    'discount_rules',                jsonb_build_object('created_by', 'immutable'),
    'late_fee_rules',                jsonb_build_object('created_by', 'immutable'),
    'fee_item_students',             jsonb_build_object('created_by', 'immutable'),
    'student_discount_eligibility',  jsonb_build_object('created_by', 'immutable'),
    'student_scholarships',          jsonb_build_object('created_by', 'immutable'),
    'student_enrollments',           jsonb_build_object('created_by', 'immutable'),
    'student_documents',             jsonb_build_object('uploaded_by', 'immutable'),
    'student_report_remarks',        jsonb_build_object('created_by', 'immutable', 'updated_by', 'current'),
    'support_tickets',               jsonb_build_object('created_by', 'immutable', 'updated_by', 'current'),
    'payment_gateways',              jsonb_build_object('updated_by', 'current'),
    'schools',                       jsonb_build_object('created_by', 'update_only'),
    'message_outbox',                jsonb_build_object('created_by', 'immutable'),
    'uploaded_files',                jsonb_build_object('uploaded_by', 'immutable'),
    'attendance_records',            jsonb_build_object('marked_by', 'immutable'),
    'attendance_sessions',           jsonb_build_object('taken_by', 'immutable'),
    'exam_results',                  jsonb_build_object('entered_by', 'immutable'),
    'invoices',                      jsonb_build_object('created_by', 'immutable'),
    'payments',                      jsonb_build_object('recorded_by', 'immutable'),
    'financial_adjustments',         jsonb_build_object('created_by', 'immutable'),
    'guardian_invitations',          jsonb_build_object('created_by', 'immutable'),
    'school_memberships',            jsonb_build_object('created_by', 'immutable'),
    'membership_roles',              jsonb_build_object('assigned_by', 'immutable'),
    'payment_verifications',         jsonb_build_object('verified_by', 'immutable'),
    'payment_reversals',             jsonb_build_object('reversed_by', 'immutable')
  );
  t text;
  spec_cols jsonb;
  col text;
  kind text;
begin
  for t, spec_cols in select key, value from jsonb_each(spec) loop
    -- A table absent from this database is skipped rather than failing the migration.
    if to_regclass(format('public.%I', t)) is null then
      raise notice 'signature guard: no table %, skipped', t;
      continue;
    end if;
    for col, kind in select key, value #>> '{}' from jsonb_each(spec_cols) loop
      execute format('drop trigger if exists %I on public.%I', t || '_signature_' || col, t);
      execute format(
        'create trigger %I before insert or update on public.%I for each row execute function public.enforce_signature_integrity(%L, %L)',
        t || '_signature_' || col, t, col, kind);
    end loop;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- The existing remark trigger did the same job for two columns; hand over to the general one
-- so there is a single rule and a single place to read it.
-- ---------------------------------------------------------------------------
drop trigger if exists student_report_remarks_author on public.student_report_remarks;
drop function if exists public.keep_report_remark_author();
