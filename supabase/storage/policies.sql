-- ============================================================================
-- STORAGE POLICIES FOR SUPABASE — NOT EXECUTED OR VERIFIED IN THIS SANDBOX
-- (the sandbox has no Supabase Storage). Review, then run in the Supabase SQL
-- editor AFTER migrations 1–5 have been applied. Verify with two test schools
-- before relying on it (see docs/03-security-and-privacy.md, "Storage").
--
-- Layout: bucket `school-documents` (PRIVATE), object path
--   <school_id>/<student_id>/<uuid>-<filename>
-- The first path segment is the tenant. Policies compare it with the caller's
-- permissions, so guessing another school's path returns nothing.
-- Uploads must also create a row in public.student_documents (the table's CHECK
-- already requires file_path to start with the school id).
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('school-documents', 'school-documents', false, 10485760, array['application/pdf', 'image/jpeg', 'image/png'])
on conflict (id) do update set public = false, file_size_limit = 10485760,
  allowed_mime_types = array['application/pdf', 'image/jpeg', 'image/png'];

create policy school_documents_read on storage.objects for select to authenticated
using (
  bucket_id = 'school-documents'
  and public.has_permission(((storage.foldername(name))[1])::uuid, 'documents.view')
);

create policy school_documents_insert on storage.objects for insert to authenticated
with check (
  bucket_id = 'school-documents'
  and public.has_permission(((storage.foldername(name))[1])::uuid, 'documents.manage')
);

create policy school_documents_delete on storage.objects for delete to authenticated
using (
  bucket_id = 'school-documents'
  and public.has_permission(((storage.foldername(name))[1])::uuid, 'documents.manage')
);

-- No update policy: files are replaced by delete + upload so every change is explicit.
-- Serve files only through short-lived signed URLs created server-side after the same check.
