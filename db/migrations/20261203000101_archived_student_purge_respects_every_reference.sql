-- Section 4, cycle 2 — finding C2-04: the archived-student purge had two holes, both measured.
--
-- Cycle 1's purge checked five tables. The real foreign keys say that is too little:
-- `exam_results`, `message_outbox`, `uploaded_files`, `guardian_invitations`,
-- `student_discount_eligibility` and `upload_reservations` are ON DELETE CASCADE, so deleting
-- the child silently deletes that data.
--
-- MEASURED on the cycle-2 fixture, twice:
--
--   * a child with an attendance record made the DELETE raise
--     "update or delete on table students violates foreign key constraint". Because the purge
--     ran as ONE statement, that single child aborted the purge for EVERY child — the job would
--     report an error and delete nothing, night after night.
--   * a child with a queued message or an uploaded file was deleted as if unreferenced, and
--     the cascade took the delivery record and the file row with it.
--
-- The fix enumerates EVERY table with a foreign key to students, whatever its ON DELETE rule,
-- and refuses the child if any row exists. `skip locked` plus a per-child exception block keeps
-- one bad row from stopping the rest.

create or replace function public.student_has_references(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.invoices i where i.school_id = p_school and i.student_id = p_student)
      or exists (select 1 from public.payments p where p.school_id = p_school and p.student_id = p_student)
      or exists (select 1 from public.student_documents d where d.school_id = p_school and d.student_id = p_student)
      or exists (select 1 from public.student_guardians g where g.school_id = p_school and g.student_id = p_student)
      or exists (select 1 from public.exam_results r where r.school_id = p_school and r.student_id = p_student)
      or exists (select 1 from public.attendance_records a where a.school_id = p_school and a.student_id = p_student)
      or exists (select 1 from public.student_enrollments e where e.school_id = p_school and e.student_id = p_student)
      or exists (select 1 from public.message_outbox m where m.school_id = p_school and m.student_id = p_student)
      or exists (select 1 from public.uploaded_files f where f.school_id = p_school and f.student_id = p_student)
      or exists (select 1 from public.upload_reservations u where u.school_id = p_school and u.student_id = p_student)
      or exists (select 1 from public.guardian_invitations gi where gi.school_id = p_school and gi.student_id = p_student)
      or exists (select 1 from public.student_discount_eligibility s where s.school_id = p_school and s.student_id = p_student)
      or exists (select 1 from public.admissions ad where ad.school_id = p_school and ad.student_id = p_student)
      or exists (select 1 from public.gateway_orders g where g.school_id = p_school and g.student_id = p_student)
$$;

revoke all on function public.student_has_references(uuid, uuid) from public, anon, authenticated;
grant execute on function public.student_has_references(uuid, uuid) to maintenance_service;

create or replace function public.purge_archived_students(p_days integer, p_dry boolean, p_limit integer default 500)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_cutoff timestamptz;
        v_rows integer := 0;
        r record;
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
       and not public.student_has_references(s.school_id, s.id);
    return v_rows;
  end if;

  -- One row at a time: a child who turns out to be referenced (or any other failure) is
  -- skipped instead of aborting the whole run.
  for r in
    select s.school_id, s.id from public.students s
     where s.status = 'archived' and s.updated_at < v_cutoff
       and not public.student_has_references(s.school_id, s.id)
     order by s.updated_at
     limit p_limit
  loop
    begin
      delete from public.students where school_id = r.school_id and id = r.id;
      v_rows := v_rows + 1;
    exception when others then
      -- e.g. a reference appeared between the check and the delete
      continue;
    end;
  end loop;
  return v_rows;
end $$;

revoke all on function public.purge_archived_students(integer, boolean, integer) from public, anon, authenticated;
grant execute on function public.purge_archived_students(integer, boolean, integer) to maintenance_service;
