-- Production-safe PostgreSQL prerequisites for Neon and disposable PostgreSQL.
-- This is intentionally versioned and contains no hosted-service dependency.
create extension if not exists pgcrypto;
create schema if not exists auth;

do $$ begin
  if not exists(select 1 from pg_roles where rolname='anon') then create role anon nologin noinherit; end if;
  if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin noinherit; end if;
  if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role nologin noinherit; end if;
end $$;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  encrypted_password text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  session_version integer not null default 0,
  password_reset_token text,
  password_reset_expires timestamptz,
  failed_logins integer not null default 0,
  locked_until timestamptz
);

create or replace function auth.uid() returns uuid
language sql stable set search_path='' as $$
  select nullif(coalesce(
    nullif(current_setting('request.jwt.claim.sub',true),''),
    nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'
  ),'')::uuid
$$;
create or replace function auth.role() returns text
language sql stable set search_path='' as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),'authenticated')
$$;
revoke all on schema auth from public,anon,authenticated;
grant usage on schema auth to authenticated; -- auth.uid() remains callable; tables stay protected
grant usage on schema auth to service_role;
revoke all on auth.users from public,anon,authenticated;
