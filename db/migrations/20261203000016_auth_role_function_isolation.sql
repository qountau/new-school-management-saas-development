-- SECURITY DEFINER routines must never be inherited through PostgreSQL's
-- implicit PUBLIC execute grant. Explicit grants to authenticated/service
-- roles remain intact; trigger execution and function-owner calls are not
-- affected. Better Auth retains only its two explicit bridge/replay grants.
do $$
declare
  routine regprocedure;
begin
  for routine in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef
  loop
    execute format('revoke execute on function %s from public', routine);
  end loop;
end $$;
