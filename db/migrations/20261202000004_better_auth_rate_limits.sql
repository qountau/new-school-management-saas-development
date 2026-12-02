-- Better Auth's shared database-backed endpoint limiter. This model is keyed
-- directly by the endpoint/client key and intentionally has no synthetic id.
create table if not exists better_auth."rateLimit" (
  key text primary key,
  count integer not null,
  "lastRequest" bigint not null
);
alter table better_auth."rateLimit" enable row level security;
revoke all on better_auth."rateLimit" from public,anon,authenticated;
