-- Dedicated Better Auth role, narrow identity bridge, conservative legacy verification,
-- and persistent atomic TOTP replay protection.
do $$ begin
  if not exists(select 1 from pg_roles where rolname='better_auth_runtime') then create role better_auth_runtime nologin noinherit; end if;
end $$;

grant usage on schema better_auth to better_auth_runtime;
grant select,insert,update,delete on all tables in schema better_auth to better_auth_runtime;
grant usage,select on all sequences in schema better_auth to better_auth_runtime;
alter default privileges in schema better_auth grant select,insert,update,delete on tables to better_auth_runtime;
alter default privileges in schema better_auth grant usage,select on sequences to better_auth_runtime;

-- Better Auth tables use RLS to deny normal app roles and explicitly admit only its role.
do $$ declare t text; begin
  foreach t in array array['user','session','account','verification','twoFactor','rateLimit'] loop
    execute format('drop policy if exists better_auth_runtime_access on better_auth.%I',t);
    execute format('create policy better_auth_runtime_access on better_auth.%I for all to better_auth_runtime using(true) with check(true)',t);
  end loop;
end $$;

-- Legacy rows have no trustworthy verification provenance. Rows with no Better Auth
-- credential account are migrated identities and must verify before sign-in.
alter table better_auth."user" add column if not exists "verificationProvenance" text;
update better_auth."user" u set "emailVerified"=false,"verificationProvenance"='legacy_unverified'
where not exists(select 1 from better_auth.account a where a."userId"=u.id and a."providerId"='credential')
  and u."verificationProvenance" is null;
update better_auth."user" set "verificationProvenance"='better_auth' where "emailVerified" and "verificationProvenance" is null;

create or replace function public.sync_better_auth_identity(p_id uuid,p_email text,p_name text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_email is null or p_email !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'Invalid identity email' using errcode='22023';
  end if;
  insert into auth.users(id,email,encrypted_password,raw_user_meta_data)
  values(p_id,lower(p_email),null,jsonb_build_object('full_name',left(coalesce(p_name,''),200)))
  on conflict(id) do update set email=excluded.email,
    raw_user_meta_data=jsonb_set(auth.users.raw_user_meta_data,'{full_name}',to_jsonb(left(coalesce(p_name,''),200)),true);
end $$;
revoke all on function public.sync_better_auth_identity(uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.sync_better_auth_identity(uuid,text,text) to better_auth_runtime;

create table better_auth.totp_replay_guard(
  user_id text not null references better_auth."user"(id) on delete cascade,
  code_digest text not null check(code_digest ~ '^[a-f0-9]{64}$'),
  accepted_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key(user_id,code_digest)
);
alter table better_auth.totp_replay_guard enable row level security;
create policy better_auth_runtime_access on better_auth.totp_replay_guard for all to better_auth_runtime using(true) with check(true);
grant select,insert,update,delete on better_auth.totp_replay_guard to better_auth_runtime;

create or replace function better_auth.consume_totp_code(p_user text,p_digest text,p_ttl_seconds integer default 120)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if p_digest !~ '^[a-f0-9]{64}$' or p_ttl_seconds not between 60 and 300 then return false; end if;
  delete from better_auth.totp_replay_guard where expires_at<now();
  insert into better_auth.totp_replay_guard(user_id,code_digest,expires_at)
  values(p_user,p_digest,now()+make_interval(secs=>p_ttl_seconds))
  on conflict(user_id,code_digest) do update set accepted_at=excluded.accepted_at,expires_at=excluded.expires_at
  where better_auth.totp_replay_guard.expires_at<now();
  return found;
end $$;
revoke all on function better_auth.consume_totp_code(text,text,integer) from public,anon,authenticated,service_role;
grant execute on function better_auth.consume_totp_code(text,text,integer) to better_auth_runtime;

revoke all on schema better_auth from anon,authenticated,service_role;
revoke all on all tables in schema better_auth from anon,authenticated,service_role;
