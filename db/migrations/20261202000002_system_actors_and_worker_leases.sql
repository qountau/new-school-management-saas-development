-- Automated work is attributed to non-login system identities, never a human.
insert into auth.users (id, email, encrypted_password, raw_user_meta_data)
values
 ('00000000-0000-4000-8000-000000000101', 'settlement-system@invalid.local', null, '{"full_name":"Settlement System Actor"}'),
 ('00000000-0000-4000-8000-000000000102', 'automation-system@invalid.local', null, '{"full_name":"Automation System Actor"}')
on conflict (id) do nothing;
insert into public.platform_admins(user_id, note) values
 ('00000000-0000-4000-8000-000000000101', 'SYSTEM ACTOR — settlement only; no credentials or human login'),
 ('00000000-0000-4000-8000-000000000102', 'SYSTEM ACTOR — scheduled automation only; no credentials or human login')
on conflict (user_id) do update set note=excluded.note;

create or replace function public.platform_settlement_actor()
returns uuid language sql security definer set search_path='' stable as $$
  select '00000000-0000-4000-8000-000000000101'::uuid
$$;
create or replace function public.platform_automation_actor()
returns uuid language sql security definer set search_path='' stable as $$
  select '00000000-0000-4000-8000-000000000102'::uuid
$$;
revoke all on function public.platform_settlement_actor() from public,anon,authenticated;
revoke all on function public.platform_automation_actor() from public,anon,authenticated,settlement_service;
grant execute on function public.platform_settlement_actor() to settlement_service;
grant execute on function public.platform_automation_actor() to maintenance_service;

-- Tokenized, expiring leases are safe with Neon transaction pooling: ownership
-- is represented by a row, not by connection/session state.
create table public.worker_leases (
  lease_name text primary key,
  lease_token uuid not null,
  lease_until timestamptz not null,
  updated_at timestamptz not null default now(),
  check (lease_name ~ '^[a-z0-9:_-]{1,100}$')
);
alter table public.worker_leases enable row level security;
alter table public.worker_leases force row level security;

create or replace function public.try_acquire_worker_lease(p_name text, p_seconds integer)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_token uuid := gen_random_uuid();
begin
  if p_name !~ '^[a-z0-9:_-]{1,100}$' or p_seconds not between 30 and 3600 then
    raise exception 'Invalid lease request' using errcode='22023';
  end if;
  insert into public.worker_leases(lease_name,lease_token,lease_until)
  values(p_name,v_token,now()+make_interval(secs=>p_seconds))
  on conflict(lease_name) do update set lease_token=excluded.lease_token,
    lease_until=excluded.lease_until,updated_at=now()
  where public.worker_leases.lease_until < now();
  if found then return v_token; end if;
  return null;
end $$;
create or replace function public.release_worker_lease(p_name text,p_token uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  delete from public.worker_leases where lease_name=p_name and lease_token=p_token;
  return found;
end $$;
revoke all on table public.worker_leases from public,anon,authenticated,maintenance_service;
revoke all on function public.try_acquire_worker_lease(text,integer) from public,anon,authenticated;
revoke all on function public.release_worker_lease(text,uuid) from public,anon,authenticated;
grant execute on function public.try_acquire_worker_lease(text,integer) to maintenance_service;
grant execute on function public.release_worker_lease(text,uuid) to maintenance_service;
