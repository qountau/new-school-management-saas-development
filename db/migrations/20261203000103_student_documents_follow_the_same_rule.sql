-- Section 4, cycle 6 — finding C6-01: `student_documents` and `uploaded_files` disagree.
--
-- MEASURED on a fresh database: a linked, active guardian read 1 row from `uploaded_files` for
-- their own child (the policy allows `is_guardian_of`), and 0 rows from `student_documents`
-- covering the same child and the same document — `student_documents_select` asked only
-- `has_permission(school_id,'documents.view')`, which the parent role deliberately does not
-- hold.
--
-- This is the S4-02 asymmetry again, on the other table. S4-02 taught the FILE ROUTE that a
-- relationship authorises a document; the policy on the sibling table still disagreed, so the
-- portal's "my child's documents" list is empty for the very people it is for.
--
-- NOT `may_view_student`. My first version of this policy was exactly that, and it was wrong:
-- that predicate is "may see the STUDENT", which `students.view` satisfies — so the bursar,
-- who holds `students.view` but deliberately NOT `documents.view`, started reading children's
-- birth certificates. `tests/db/security.test.mjs` ("an accountant cannot read student
-- documents") caught it.
--
-- The correct rule keeps the two questions separate:
--   * a RELATIONSHIP to the child (guardian, or the student themselves) authorises the
--     document, exactly as it authorises the file in `uploaded_files`; and
--   * a staff member still needs the DOCUMENT permission.
create or replace function public.may_read_student_document(p_school uuid, p_student uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_guardian_of(p_school, p_student)
      or public.is_own_student(p_school, p_student)
      or public.has_permission(p_school, 'documents.view')
$$;
revoke all on function public.may_read_student_document(uuid, uuid) from public, anon;
grant execute on function public.may_read_student_document(uuid, uuid) to authenticated;

drop policy if exists student_documents_select on public.student_documents;
create policy student_documents_select on public.student_documents for select to authenticated
  using (public.may_read_student_document(school_id, student_id));
