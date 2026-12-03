-- Atomic, idempotent platform school/owner provisioning. The Better Auth login
-- remains unable to read auth.users or business tables. Only this platform-admin
-- boundary can resolve the minimum legacy identity datum (UUID), create/link the
-- identity, create the school, and record its audit trail in one transaction.

create table public.platform_school_provisioning_requests (
  idempotency_key uuid primary key,
  request_hash text not null check (request_hash ~ '^[a-f0-9]{64}$'),
  requested_by uuid not null references auth.users(id) on delete restrict,
  school_id uuid not null unique references public.schools(id) on delete restrict,
  owner_user_id uuid not null references auth.users(id) on delete restrict,
  account_kind text not null check (account_kind in ('created','legacy','existing')),
  credential_active boolean not null,
  activation_status text not null check (activation_status in ('not_needed','pending','sending','sent','failed','ambiguous')),
  activation_attempts integer not null default 0 check (activation_attempts >= 0),
  activation_started_at timestamptz,
  activation_finished_at timestamptz,
  activation_error_category text check (activation_error_category is null or activation_error_category in ('configuration','transport','database','unknown')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.platform_school_provisioning_requests enable row level security;
alter table public.platform_school_provisioning_requests force row level security;
revoke all on public.platform_school_provisioning_requests from public,anon,authenticated,service_role,better_auth_runtime;

create or replace function public.platform_resolve_legacy_identity(p_email text)
returns uuid language plpgsql security definer set search_path='' stable as $$
declare v_id uuid;
begin
  perform public.platform_assert_admin();
  select u.id into v_id from auth.users u where lower(u.email)=lower(btrim(p_email)) limit 1;
  return v_id;
end $$;
revoke all on function public.platform_resolve_legacy_identity(text) from public,anon,authenticated,service_role,better_auth_runtime;

create or replace function public.platform_provision_school_owner(
  p_idempotency_key uuid,
  p_owner_name text,
  p_owner_email text,
  p_owner_phone text,
  p_name text,
  p_slug text,
  p_school_type text,
  p_region text default null,
  p_district text default null,
  p_phone text default null,
  p_email text default null,
  p_plan text default 'trial',
  p_trial_days integer default 30
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_actor uuid := auth.uid();
  v_owner uuid;
  v_school uuid;
  v_email text := lower(btrim(coalesce(p_owner_email,'')));
  v_owner_name text := btrim(coalesce(p_owner_name,''));
  v_slug text := lower(btrim(coalesce(p_slug,'')));
  v_request_hash text;
  v_kind text;
  v_credential_active boolean;
  v_activation_status text;
  v_existing public.platform_school_provisioning_requests%rowtype;
begin
  perform public.platform_assert_admin();
  if p_idempotency_key is null then raise exception 'Provisioning request id is required' using errcode='22023'; end if;
  if v_email !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Invalid owner email' using errcode='22023'; end if;
  if char_length(v_owner_name) not between 2 and 120 then raise exception 'Owner name must be 2 to 120 characters' using errcode='22023'; end if;

  v_request_hash := encode(public.digest(concat_ws(E'\n',v_owner_name,v_email,coalesce(p_owner_phone,''),coalesce(p_name,''),v_slug,
    coalesce(p_school_type,''),coalesce(p_region,''),coalesce(p_district,''),coalesce(p_phone,''),coalesce(p_email,''),
    coalesce(p_plan,''),coalesce(p_trial_days::text,'')),'sha256'),'hex');

  perform pg_advisory_xact_lock(hashtextextended('platform-provision:'||p_idempotency_key::text,0));
  select * into v_existing from public.platform_school_provisioning_requests where idempotency_key=p_idempotency_key;
  if found then
    if v_existing.request_hash<>v_request_hash then raise exception 'Provisioning request id was already used for different data' using errcode='22023'; end if;
    return jsonb_build_object('school_id',v_existing.school_id,'owner_user_id',v_existing.owner_user_id,
      'account_kind',v_existing.account_kind,'credential_active',v_existing.credential_active,
      'activation_status',v_existing.activation_status,'replayed',true);
  end if;

  -- Different request ids for the same email/slug are serialized as well.
  perform pg_advisory_xact_lock(hashtextextended('platform-owner:'||v_email,0));
  perform pg_advisory_xact_lock(hashtextextended('platform-school:'||v_slug,0));

  select u.id::uuid into v_owner from better_auth."user" u where lower(u.email)=v_email;
  if found then
    v_kind := 'existing';
  else
    v_owner := public.platform_resolve_legacy_identity(v_email);
    if v_owner is null then v_owner:=gen_random_uuid();v_kind:='created'; else v_kind:='legacy'; end if;
    insert into better_auth."user"(id,name,email,"emailVerified","verificationProvenance")
    values(v_owner::text,v_owner_name,v_email,false,'owner_activation_pending');
  end if;

  -- Narrow identity bridge; no password hash is copied or created.
  perform public.sync_better_auth_identity(v_owner,v_email,v_owner_name);
  select u."emailVerified" and exists(select 1 from better_auth.account a
    where a."userId"=u.id and a."providerId"='credential' and a.password is not null)
    into v_credential_active from better_auth."user" u where u.id=v_owner::text;
  v_credential_active:=coalesce(v_credential_active,false);
  if not v_credential_active then
    update better_auth."user" set "verificationProvenance"='owner_activation_pending'
    where id=v_owner::text and not "emailVerified";
  end if;

  v_school:=public.platform_create_school(v_owner,p_name,v_slug,p_school_type,p_region,p_district,p_phone,p_email,p_plan,p_trial_days);
  if nullif(btrim(coalesce(p_owner_phone,'')),'') is not null then
    update public.profiles set phone=btrim(p_owner_phone),updated_at=now() where id=v_owner;
  end if;
  v_activation_status:=case when v_credential_active then 'not_needed' else 'pending' end;
  insert into public.platform_school_provisioning_requests(
    idempotency_key,request_hash,requested_by,school_id,owner_user_id,account_kind,credential_active,activation_status)
  values(p_idempotency_key,v_request_hash,v_actor,v_school,v_owner,v_kind,v_credential_active,v_activation_status);
  perform public.write_platform_audit('owner.account_linked',v_school,v_owner::text,
    jsonb_build_object('account_kind',v_kind,'activation_status',v_activation_status,'provisioning_request',p_idempotency_key));
  return jsonb_build_object('school_id',v_school,'owner_user_id',v_owner,'account_kind',v_kind,
    'credential_active',v_credential_active,'activation_status',v_activation_status,'replayed',false);
end $$;

create or replace function public.platform_claim_owner_activation(p_idempotency_key uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform public.platform_assert_admin();
  update public.platform_school_provisioning_requests set activation_status='sending',activation_attempts=activation_attempts+1,
    activation_started_at=now(),activation_finished_at=null,activation_error_category=null,updated_at=now()
  where idempotency_key=p_idempotency_key and activation_status in ('pending','failed');
  return found;
end $$;

create or replace function public.platform_claim_school_owner_activation(p_school uuid,p_owner_email text)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_key uuid;v_status text;
begin
  perform public.platform_assert_admin();
  select idempotency_key,activation_status into v_key,v_status
  from public.platform_school_provisioning_requests r where r.school_id=p_school
    and exists(select 1 from better_auth."user" u where u.id=r.owner_user_id::text and lower(u.email)=lower(btrim(p_owner_email)))
  for update;
  if not found then return null; end if;
  if v_status='ambiguous' then raise exception 'Activation delivery has an ambiguous outcome and must be reconciled before retry' using errcode='55000'; end if;
  if v_status='not_needed' then return null; end if;
  update public.platform_school_provisioning_requests set activation_status='sending',activation_attempts=activation_attempts+1,
    activation_started_at=now(),activation_finished_at=null,activation_error_category=null,updated_at=now()
  where idempotency_key=v_key;
  return v_key;
end $$;

create or replace function public.platform_reconcile_owner_activation(p_idempotency_key uuid,p_resolution text,p_evidence text)
returns void language plpgsql security definer set search_path='' as $$
declare v public.platform_school_provisioning_requests%rowtype;
begin
  perform public.platform_assert_admin();
  if p_resolution not in ('confirmed_sent','confirmed_not_submitted') or char_length(btrim(coalesce(p_evidence,'')))<10 then
    raise exception 'A valid resolution and evidence of at least 10 characters are required' using errcode='22023';
  end if;
  update public.platform_school_provisioning_requests set
    activation_status=case when p_resolution='confirmed_sent' then 'sent' else 'failed' end,
    activation_finished_at=now(),activation_error_category=case when p_resolution='confirmed_sent' then null else 'transport' end,updated_at=now()
  where idempotency_key=p_idempotency_key and activation_status in ('sending','ambiguous') returning * into v;
  if not found then raise exception 'Activation delivery is not awaiting reconciliation' using errcode='55000'; end if;
  perform public.write_platform_audit('owner.activation_reconciled',v.school_id,v.owner_user_id::text,
    jsonb_build_object('provisioning_request',p_idempotency_key,'resolution',p_resolution,'evidence',left(btrim(p_evidence),500)));
end $$;

create or replace function public.platform_report_owner_activation(p_idempotency_key uuid,p_success boolean,p_category text default null)
returns void language plpgsql security definer set search_path='' as $$
declare v public.platform_school_provisioning_requests%rowtype;v_category text;
begin
  perform public.platform_assert_admin();
  v_category:=case when p_category in ('configuration','transport','database') then p_category when p_success then null else 'unknown' end;
  update public.platform_school_provisioning_requests set activation_status=case when p_success then 'sent' when v_category='transport' then 'ambiguous' else 'failed' end,
    activation_finished_at=now(),activation_error_category=v_category,updated_at=now()
  where idempotency_key=p_idempotency_key and activation_status='sending' returning * into v;
  if not found then raise exception 'Activation delivery is not currently claimed' using errcode='55000'; end if;
  perform public.write_platform_audit(case when p_success then 'owner.activation_sent' when v_category='transport' then 'owner.activation_ambiguous' else 'owner.activation_failed' end,
    v.school_id,v.owner_user_id::text,jsonb_build_object('provisioning_request',p_idempotency_key,'category',v_category,'attempt',v.activation_attempts));
end $$;

revoke all on function public.platform_provision_school_owner(uuid,text,text,text,text,text,text,text,text,text,text,text,integer),
  public.platform_claim_owner_activation(uuid),public.platform_claim_school_owner_activation(uuid,text),public.platform_reconcile_owner_activation(uuid,text,text),public.platform_report_owner_activation(uuid,boolean,text)
  from public,anon,service_role,better_auth_runtime;
grant execute on function public.platform_provision_school_owner(uuid,text,text,text,text,text,text,text,text,text,text,text,integer),
  public.platform_claim_owner_activation(uuid),public.platform_claim_school_owner_activation(uuid,text),public.platform_reconcile_owner_activation(uuid,text,text),public.platform_report_owner_activation(uuid,boolean,text)
  to authenticated;
