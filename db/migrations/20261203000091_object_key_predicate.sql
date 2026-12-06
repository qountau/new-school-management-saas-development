-- Section 4 (S4-01) — object keys are structural, enforced by the database.
--
-- MEASURED BEFORE THIS MIGRATION: `reserve_file_upload` accepted a key whose only test
-- was the string prefix `^uploads/<school>/`. Every one of these was accepted:
--
--   uploads/<A>/../<B>/x.pdf     a traversal into another school
--   uploads/<A>/%2e%2e/<B>/x.pdf percent-encoded traversal
--   uploads/<A>//x.pdf           an empty path segment
--   uploads/<A>/x.pdf\n          a trailing newline
--
-- and `complete_file_upload` then copied that string into `uploaded_files.storage_path`.
-- The application layer refused the traversal variant, but the database is the layer that
-- stores the value, and the constraint on `uploaded_files` was the same prefix test.
--
-- A storage key is now exactly `uploads/<uuid>/<single safe segment>`: no empty segment,
-- no `.`/`..`, no percent sign, no leading dot or space, no trailing space or dot. Both
-- the reservation and the file row use the same rule, so the two layers cannot disagree.

create or replace function public.is_well_formed_object_key(p_key text)
returns boolean language sql immutable set search_path = '' as $$
  select p_key is not null
     and length(p_key) between 1 and 400
     and p_key ~ '^uploads/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9][A-Za-z0-9._ -]{0,179}$'
     and position('..' in p_key) = 0
     and position('//' in p_key) = 0
     and position('%' in p_key) = 0
     and p_key !~ '[ .]$'
$$;

revoke all on function public.is_well_formed_object_key(text) from public;
grant execute on function public.is_well_formed_object_key(text) to authenticated, anon;

-- The constraint and the tightened reservation live in 20261203000092: a CHECK that calls a
-- function created in the SAME transaction is validated against a snapshot that cannot see
-- it, so every row appeared to fail (measured).
