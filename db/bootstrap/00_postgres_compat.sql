-- ============================================================================
-- LOCAL TEST BOOTSTRAP ONLY. NEVER run this file on Neon Production.
-- Production migrations expect PostgreSQL roles and a compatibility identity schema.
-- This file creates only those prerequisites so migrations and RLS policies can
-- execute on a disposable plain PostgreSQL test instance.
-- ============================================================================

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  encrypted_password text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  -- Historical compatibility columns. Better Auth does not read or write them.
  session_version int not null default 0,
  password_reset_token text,
  password_reset_expires timestamptz,
  failed_logins int not null default 0,
  locked_until timestamptz
);

-- Sandbox-only: DB-backed login throttle shared by all server instances
-- (fixes the per-instance in-memory Map). Password-reset tokens are stored
-- hashed; only the hash column is ever compared.
create table if not exists auth.login_attempts (
  key text primary key,
  attempts int not null default 0,
  first_at timestamptz not null default now()
);

-- The DAL places the verified user UUID in transaction-local request settings.
create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(
    coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    ),
    ''
  )::uuid
$$;

create or replace function auth.role() returns text
language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon')
$$;

grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.role() to anon, authenticated, service_role;
-- Application roles cannot read compatibility identities directly.
revoke all on auth.users from anon, authenticated;
