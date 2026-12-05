-- S2-059: deleting an academic year silently destroyed history through a cascade.
--
-- The FKs already protect money: `student_enrollments`, `fee_structures` and `invoices` are
-- NO ACTION, so a year with any of them cannot be deleted at all. Measured: the delete failed
-- with 23503 rather than orphaning a financial record. That part was sound.
--
-- What was not sound is everything the FKs let through with ON DELETE CASCADE:
--
--   academic_years -> terms              -> CASCADE
--   academic_years -> exams              -> CASCADE   -> exam_results -> CASCADE
--   academic_years -> teacher_assignments-> CASCADE
--   academic_years -> timetable_slots    -> CASCADE
--
-- Measured on a fresh database with a year that holds history but no money (no enrollments,
-- no invoices -- e.g. exam records imported before enrollment):
--
--   delete from academic_years where id = <2025>          -> ACCEPTED (rowCount=1)
--   terms 1 -> 0, exams 1 -> 0, exam_results 1 -> 0
--
-- One statement by a user holding `academics.manage` (a permission with no finance rights)
-- erased a academic year, its terms, its exams and every mark inside them. `exam_results`
-- records who entered each mark and when; that row is the only provenance for a grade, and
-- nothing outside this chain points at it.
--
-- The cascade was unused: no app path and no database function deletes an academic year
-- (`grep` over src/ and prosrc found none). Removing it costs nothing and closes the door.
--
-- Change: `exams` and `terms` become NO ACTION. A school that really wants a year gone must
-- delete the history deliberately, in order, rather than having it swept up silently. Exam
-- results are the reason this is not merely tidy: they are evidence a parent can ask about.

-- 1. the year -> exams cascade
alter table public.exams drop constraint if exists exams_school_id_academic_year_id_fkey;
alter table public.exams
  add constraint exams_school_id_academic_year_id_fkey
  foreign key (school_id, academic_year_id) references public.academic_years(school_id, id);

-- 2. the year -> terms cascade, and term -> exams becomes NO ACTION to match
alter table public.terms drop constraint if exists terms_school_id_academic_year_id_fkey;
alter table public.terms
  add constraint terms_school_id_academic_year_id_fkey
  foreign key (school_id, academic_year_id) references public.academic_years(school_id, id);

alter table public.exams drop constraint if exists exams_school_id_term_id_fkey;
alter table public.exams
  add constraint exams_school_id_term_id_fkey
  foreign key (school_id, term_id) references public.terms(school_id, id);

-- 3. exam results are evidence: their loss must never be a side effect. `exam_results` keeps
--    its cascade from `exams` (deleting an exam on purpose still needs its marks removed), but
--    an exam can no longer disappear because a year did.
--
-- teacher_assignments and timetable_slots keep their cascade: they hold no historical
-- evidence, they are current-state rosters, and they make up the bulk of a routine cleanup.
-- That is a deliberate asymmetry, not an oversight.

create or replace function public.academic_year_delete_is_deliberate()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $function$
declare
  v_terms int;
  v_exams int;
begin
  if not pg_has_role(current_user, 'authenticated', 'MEMBER') then
    return old;
  end if;

  -- The financial tables are already NO ACTION, so reaching here means the year holds no
  -- money. It may still hold history, and that is what the user must confirm.
  select count(*) into v_terms from public.terms where school_id = old.school_id and academic_year_id = old.id;
  select count(*) into v_exams from public.exams where school_id = old.school_id and academic_year_id = old.id;
  if v_terms > 0 or v_exams > 0 then
    raise exception
      'This academic year still holds % term(s) and % exam(s). Remove them deliberately first.',
      v_terms, v_exams
      using errcode = '23503',
            hint = 'A year is not deleted with its history attached; exam marks are a record a parent can ask about.';
  end if;

  return old;
end
$function$;

revoke all on function public.academic_year_delete_is_deliberate() from public;

drop trigger if exists academic_years_delete_is_deliberate on public.academic_years;
create trigger academic_years_delete_is_deliberate
  before delete on public.academic_years
  for each row execute function public.academic_year_delete_is_deliberate();
