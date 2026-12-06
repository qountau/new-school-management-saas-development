-- Section 4, cycle 2 — finding C2-03: the CSV export walked around the scoping.
--
-- `EXPORTS.students.sql` filters on `s.school_id = $1` and nothing else, while the route
-- authorises on `students.view`. Since the owner's teacher-scoping decision, a teacher holds
-- `students.view` but may only see their own classes — so the route and the table disagree and
-- the export is the path that wins: a teacher who cannot OPEN another class's pupil record in
-- the UI can DOWNLOAD every pupil in the school as a spreadsheet.
--
-- MEASURED on the cycle-2 fixture: the export query returned 2 pupils to a teacher whose
-- policy view contained 1.
--
-- The fix states the rule once, as a set, so the export cannot drift from the policy again.
-- `export_visible_student_ids` is deliberately the same predicate the policy uses
-- (`may_view_student`), not a second copy of it.

create or replace function public.export_visible_student_ids(p_school uuid)
returns setof uuid language sql stable security definer set search_path = '' as $$
  select s.id from public.students s
  where s.school_id = p_school
    and public.may_view_student(s.school_id, s.id)
$$;

revoke all on function public.export_visible_student_ids(uuid) from public, anon;
grant execute on function public.export_visible_student_ids(uuid) to authenticated;
