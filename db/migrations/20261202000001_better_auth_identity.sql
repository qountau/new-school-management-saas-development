-- Self-managed Better Auth on PostgreSQL. Existing business UUIDs are retained:
-- better_auth."user".id is populated from the legacy compatibility identity table.
create schema if not exists better_auth;

create table better_auth."user" (
  id text primary key default gen_random_uuid()::text,
  name text not null,
  email text not null unique,
  "emailVerified" boolean not null default false,
  image text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "twoFactorEnabled" boolean not null default false,
  constraint better_auth_user_uuid check (id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
);
create table better_auth.session (
  id text primary key default gen_random_uuid()::text,
  "expiresAt" timestamptz not null,
  token text not null unique,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "ipAddress" text,
  "userAgent" text,
  "userId" text not null references better_auth."user"(id) on delete cascade
);
create index better_auth_session_user_idx on better_auth.session("userId");
create table better_auth.account (
  id text primary key default gen_random_uuid()::text,
  "accountId" text not null,
  "providerId" text not null,
  "userId" text not null references better_auth."user"(id) on delete cascade,
  "accessToken" text, "refreshToken" text, "idToken" text,
  "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz,
  scope text, password text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
create index better_auth_account_user_idx on better_auth.account("userId");
create unique index better_auth_account_provider_idx on better_auth.account("providerId", "accountId");
create table better_auth.verification (
  id text primary key default gen_random_uuid()::text,
  identifier text not null,
  value text not null,
  "expiresAt" timestamptz not null,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
create index better_auth_verification_identifier_idx on better_auth.verification(identifier);
create table better_auth."twoFactor" (
  id text primary key default gen_random_uuid()::text,
  "userId" text not null references better_auth."user"(id) on delete cascade,
  secret text not null,
  "backupCodes" text not null,
  verified boolean not null default false,
  "failedVerificationCount" integer not null default 0,
  "lockedUntil" timestamptz
);
create unique index better_auth_two_factor_user_idx on better_auth."twoFactor"("userId");

-- Preserve all existing profile/membership/guardian/admin/history foreign keys by
-- assigning Better Auth the existing UUID. Password material is deliberately not
-- copied: owners must complete Better Auth's mailed recovery flow.
insert into better_auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
select u.id::text, coalesce(nullif(p.full_name, ''), split_part(u.email, '@', 1)), lower(u.email),
       true, coalesce(u.created_at, now()), now()
from auth.users u left join public.profiles p on p.id = u.id
on conflict (id) do nothing;

alter table better_auth."user" enable row level security;
alter table better_auth.session enable row level security;
alter table better_auth.account enable row level security;
alter table better_auth.verification enable row level security;
alter table better_auth."twoFactor" enable row level security;
-- Better Auth connects using its dedicated auth owner/runtime role. Application
-- roles receive no grants and therefore cannot read credentials, tokens, or MFA secrets.
revoke all on schema better_auth from public, anon, authenticated;
revoke all on all tables in schema better_auth from public, anon, authenticated;
