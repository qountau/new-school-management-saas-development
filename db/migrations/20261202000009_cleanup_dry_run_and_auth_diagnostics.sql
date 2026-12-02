-- Better Auth 1.4+ requires the standard synthetic id on every adapter model.
-- The earlier rate-limit migration incorrectly made key the primary key.
alter table better_auth."rateLimit" add column if not exists id text default gen_random_uuid()::text;
update better_auth."rateLimit" set id=gen_random_uuid()::text where id is null;
alter table better_auth."rateLimit" alter column id set not null;
do $$ declare c text; begin
  select conname into c from pg_constraint where conrelid='better_auth."rateLimit"'::regclass and contype='p';
  if c is not null and c<>'rateLimit_id_pkey' then execute format('alter table better_auth."rateLimit" drop constraint %I',c); end if;
  if not exists(select 1 from pg_constraint where conrelid='better_auth."rateLimit"'::regclass and contype='p') then
    alter table better_auth."rateLimit" add constraint "rateLimit_id_pkey" primary key(id);
  end if;
end $$;
create unique index if not exists better_auth_rate_limit_key_uq on better_auth."rateLimit"(key);

-- Read-only cleanup queue inspection for strict dry runs. This migration does not alter runtime credentials.
create or replace function public.peek_file_deletions(p_limit integer default 20)
returns table(id uuid,school_id uuid,storage_path text)
language sql security definer set search_path='' stable as $$
  select f.id,f.school_id,f.storage_path from public.uploaded_files f
  where f.deletion_status in ('pending','failed') and f.deletion_attempts<10
  order by f.deletion_requested_at nulls first,f.id limit least(greatest(p_limit,1),100)
$$;
revoke all on function public.peek_file_deletions(integer) from public,anon,authenticated,service_role;
grant execute on function public.peek_file_deletions(integer) to maintenance_service;
