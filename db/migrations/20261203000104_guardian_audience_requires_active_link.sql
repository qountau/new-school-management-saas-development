-- Section 4, cycle 8 — C8-01.
--
-- A guardian whose link to the school had been revoked could still read guardian-only
-- announcements, including the body text.
--
-- MEASURED before the change (a parent with one child, link active → revoked):
--   linked  -> parent reads: ["Everyone","Guardians only"]
--   revoked -> parent reads: ["Everyone","Guardians only"]     <-- still visible
--   notify_announcement after revocation: 0 rows               <-- fan-out already correct
--
-- The fan-out in public.notify_announcement (20261203000042) only addresses guardians with an
-- *active* student_guardians link, and public.is_guardian_of (used by uploaded_files,
-- student_documents and the finance policies) also requires sg.active. Public policy
-- is_school_guardian was the one place that did not: it asked only "does a guardians row with
-- this user_id exist", so the audience check outlived the relationship it describes.
--
-- Effect: a parent who left the school — or whose child left — kept reading the current
-- guardians-only announcements of that school. The notification was correctly withheld, which
-- is precisely the inconsistency: the system knew the link was gone for writes but not for reads.
--
-- Fix: is_school_guardian now means "guardian of at least one ACTIVE link", matching
-- is_guardian_of and the fan-out. It is referenced only by announcements_select, so the blast
-- radius is that one policy; the audience helper is the right single place to correct.

create or replace function public.is_school_guardian(p_school uuid)
returns boolean
language sql
stable
security definer
set search_path to ''
as $function$
  select exists (
    select 1
    from public.guardians g
    join public.student_guardians sg
      on sg.school_id = g.school_id and sg.guardian_id = g.id
    where g.school_id = p_school
      and g.user_id = auth.uid()
      and sg.active
  );
$function$;

comment on function public.is_school_guardian(uuid) is
  'True when the caller is a guardian of at least one ACTIVE student link in the school. A revoked link removes access to guardian-audience announcements, matching notify_announcement.';
