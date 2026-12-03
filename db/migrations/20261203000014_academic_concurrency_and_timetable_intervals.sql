-- Forward-only correction for academic state concurrency and timetable overlap.
-- Migration 57 remains immutable. This migration replaces its trigger functions
-- and expands trigger coverage without weakening its existing constraints.
--
-- Rollback consideration: removing these rules would re-open double-booking and
-- current-term races. Any manual rollback must first prove no conflicting rows
-- exist and restore an equivalent serialized invariant.

create or replace function public.enforce_current_term_invariant()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  year_row public.academic_years%rowtype;
begin
  -- The parent row is the serialization point for term activation versus year
  -- deactivation/date changes. A concurrent year update must finish first or
  -- wait until this term transition completes.
  select * into year_row
  from public.academic_years
  where school_id = new.school_id and id = new.academic_year_id
  for update;

  if not found or new.starts_on < year_row.starts_on or new.ends_on > year_row.ends_on then
    raise exception 'term must fall within its academic year' using errcode = '23514';
  end if;
  if new.is_current and not year_row.is_current then
    raise exception 'current term must belong to current academic year' using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.protect_current_year_term()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  -- Explicitly retain the parent row lock as the common serialization point;
  -- the UPDATE already owns it, and term writes request this same lock.
  perform 1 from public.academic_years y
  where y.school_id = old.school_id and y.id = old.id
  for update;

  -- Lock child rows before evaluating current state and date containment.
  perform 1
  from public.terms t
  where t.school_id = old.school_id and t.academic_year_id = old.id
  order by t.id
  for update;

  if exists (
    select 1 from public.terms t
    where t.school_id = old.school_id and t.academic_year_id = old.id
      and (t.starts_on < new.starts_on or t.ends_on > new.ends_on)
  ) then
    raise exception 'academic year dates must contain every existing term' using errcode = '23514';
  end if;

  if old.is_current and not new.is_current and exists (
    select 1 from public.terms t
    where t.school_id = old.school_id and t.academic_year_id = old.id and t.is_current
  ) then
    raise exception 'clear the current term before changing the current academic year' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger academic_year_current_term_invariant on public.academic_years;
create trigger academic_year_current_term_invariant
before update of is_current, starts_on, ends_on on public.academic_years
for each row execute function public.protect_current_year_term();

create or replace function public.enforce_timetable_slot_invariant()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  old_domain text;
  new_domain text;
begin
  -- One transaction-scoped lock covers the whole school/year/day schedule, not
  -- a period number. Thus different period IDs cannot race overlapping rows.
  new_domain := new.school_id::text || ':' || new.academic_year_id::text || ':' || new.weekday::text;
  if tg_op = 'UPDATE' then
    old_domain := old.school_id::text || ':' || old.academic_year_id::text || ':' || old.weekday::text;
  end if;

  -- Updates crossing domains lock both in lexical order to avoid lock-order
  -- inversions. Hash collisions only add serialization; they cannot weaken it.
  if old_domain is not null and old_domain <> new_domain and old_domain < new_domain then
    perform pg_advisory_xact_lock(hashtextextended(old_domain, 0));
    perform pg_advisory_xact_lock(hashtextextended(new_domain, 0));
  elsif old_domain is not null and old_domain <> new_domain then
    perform pg_advisory_xact_lock(hashtextextended(new_domain, 0));
    perform pg_advisory_xact_lock(hashtextextended(old_domain, 0));
  else
    perform pg_advisory_xact_lock(hashtextextended(new_domain, 0));
  end if;

  if new.ends_at <= new.starts_at then
    raise exception 'timetable slot must end after it starts' using errcode = '23514';
  end if;

  if new.subject_id is not null and not exists (
    select 1 from public.class_subjects cs
    where cs.school_id = new.school_id and cs.class_id = new.class_id and cs.subject_id = new.subject_id
  ) then
    raise exception 'subject is not attached to class' using errcode = '23514';
  end if;

  -- Class-wide rows (stream_id null) conflict with every stream in the class;
  -- stream rows conflict with their own stream and any class-wide row.
  if exists (
    select 1 from public.timetable_slots s
    where s.school_id = new.school_id and s.academic_year_id = new.academic_year_id
      and s.weekday = new.weekday and s.id <> new.id
      and new.starts_at < s.ends_at and new.ends_at > s.starts_at
      and s.class_id = new.class_id
      and (s.stream_id is null or new.stream_id is null or s.stream_id = new.stream_id)
  ) then
    raise exception 'class or stream already has an overlapping slot' using errcode = '23505';
  end if;

  if new.membership_id is not null and exists (
    select 1 from public.timetable_slots s
    where s.school_id = new.school_id and s.academic_year_id = new.academic_year_id
      and s.weekday = new.weekday and s.id <> new.id
      and new.starts_at < s.ends_at and new.ends_at > s.starts_at
      and s.membership_id = new.membership_id
  ) then
    raise exception 'teacher already has an overlapping slot' using errcode = '23505';
  end if;

  if nullif(btrim(new.room), '') is not null and exists (
    select 1 from public.timetable_slots s
    where s.school_id = new.school_id and s.academic_year_id = new.academic_year_id
      and s.weekday = new.weekday and s.id <> new.id
      and new.starts_at < s.ends_at and new.ends_at > s.starts_at
      and lower(btrim(s.room)) = lower(btrim(new.room))
  ) then
    raise exception 'room already has an overlapping slot' using errcode = '23505';
  end if;

  return new;
end;
$$;

drop trigger timetable_slot_workflow_invariant on public.timetable_slots;
create trigger timetable_slot_workflow_invariant
before insert or update of school_id, academic_year_id, class_id, stream_id,
  weekday, period, subject_id, membership_id, room, starts_at, ends_at
on public.timetable_slots
for each row execute function public.enforce_timetable_slot_invariant();
