-- Forward-only academic workflow invariants.
-- Rollback consideration: drop the two triggers/functions only after confirming
-- callers independently enforce the same current-term and timetable rules.

create or replace function public.enforce_current_term_invariant()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  year_row public.academic_years%rowtype;
begin
  select * into year_row
  from public.academic_years
  where school_id = new.school_id and id = new.academic_year_id;

  if not found or new.starts_on < year_row.starts_on or new.ends_on > year_row.ends_on then
    raise exception 'term must fall within its academic year' using errcode = '23514';
  end if;
  if new.is_current and not year_row.is_current then
    raise exception 'current term must belong to current academic year' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger terms_current_year_invariant
before insert or update of academic_year_id, starts_on, ends_on, is_current
on public.terms
for each row execute function public.enforce_current_term_invariant();

create or replace function public.protect_current_year_term()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if old.is_current and not new.is_current and exists (
    select 1 from public.terms t
    where t.school_id = old.school_id and t.academic_year_id = old.id and t.is_current
  ) then
    raise exception 'clear the current term before changing the current academic year' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger academic_year_current_term_invariant
before update of is_current on public.academic_years
for each row execute function public.protect_current_year_term();

create or replace function public.enforce_timetable_slot_invariant()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  -- Serialize competing slots for the same school/year/day/period so the
  -- conflict checks remain deterministic under concurrent requests.
  perform pg_advisory_xact_lock(hashtextextended(
    new.school_id::text || ':' || new.academic_year_id::text || ':' || new.weekday::text || ':' || new.period::text,
    0
  ));

  if new.subject_id is not null and not exists (
    select 1 from public.class_subjects cs
    where cs.school_id = new.school_id and cs.class_id = new.class_id and cs.subject_id = new.subject_id
  ) then
    raise exception 'subject is not attached to class' using errcode = '23514';
  end if;

  if new.membership_id is not null and exists (
    select 1 from public.timetable_slots s
    where s.school_id = new.school_id and s.academic_year_id = new.academic_year_id
      and s.weekday = new.weekday and s.period = new.period
      and s.membership_id = new.membership_id and s.id <> new.id
  ) then
    raise exception 'teacher already has a slot in this period' using errcode = '23505';
  end if;

  if nullif(btrim(new.room), '') is not null and exists (
    select 1 from public.timetable_slots s
    where s.school_id = new.school_id and s.academic_year_id = new.academic_year_id
      and s.weekday = new.weekday and s.period = new.period
      and lower(btrim(s.room)) = lower(btrim(new.room)) and s.id <> new.id
  ) then
    raise exception 'room already has a slot in this period' using errcode = '23505';
  end if;

  return new;
end;
$$;

create trigger timetable_slot_workflow_invariant
before insert or update of school_id, academic_year_id, class_id, weekday, period, subject_id, membership_id, room
on public.timetable_slots
for each row execute function public.enforce_timetable_slot_invariant();
