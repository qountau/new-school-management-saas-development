-- Correct ambiguous historical evidence without deleting financial history.
-- Migration 000003 could not prove that legacy amount/currency came from a provider,
-- so those copied provider fields are conservatively reset to NULL and recorded as unverified.
alter table public.unmatched_payments
  add column if not exists evidence_status text,
  add column if not exists evidence_source text,
  add column if not exists evidence_confirmed_at timestamptz,
  add column if not exists evidence_note text;

update public.unmatched_payments
set expected_amount=coalesce(expected_amount,amount),
    expected_currency=coalesce(expected_currency,currency),
    provider_amount=null,
    provider_currency=null,
    evidence_status='unverified',
    evidence_source='legacy_migration',
    evidence_confirmed_at=null,
    evidence_note='Legacy expected values are not provider-confirmed evidence'
where evidence_status is null;

alter table public.unmatched_payments alter column evidence_status set default 'unverified';
alter table public.unmatched_payments alter column evidence_status set not null;
alter table public.unmatched_payments
  add constraint unmatched_evidence_status_chk check(evidence_status in ('unverified','partial_provider','provider_confirmed','provider_conflict')),
  add constraint unmatched_evidence_consistency_chk check(
    (evidence_status='provider_confirmed' and provider_amount is not null and provider_currency is not null and evidence_confirmed_at is not null)
    or (evidence_status<>'provider_confirmed' and evidence_confirmed_at is null)
  );

create table public.unmatched_payment_observations(
  id bigint generated always as identity primary key,
  unmatched_id uuid not null references public.unmatched_payments(id) on delete restrict,
  provider_amount numeric(14,2),
  provider_currency char(3),
  gateway_transid text,
  gateway_reference text,
  evidence_status text not null check(evidence_status in ('unverified','partial_provider','provider_confirmed','provider_conflict')),
  observed_at timestamptz not null default now(),
  check(provider_amount is null or provider_amount>0),
  check(provider_currency is null or provider_currency ~ '^[A-Z]{3}$')
);
create index unmatched_observations_parent_idx on public.unmatched_payment_observations(unmatched_id,observed_at desc);
alter table public.unmatched_payment_observations enable row level security;
create policy unmatched_observations_read on public.unmatched_payment_observations for select to authenticated
using(exists(select 1 from public.unmatched_payments u where u.id=unmatched_id));
revoke all on public.unmatched_payment_observations from public,anon,authenticated;
grant select on public.unmatched_payment_observations to authenticated;

create table public.unmatched_payment_resolutions(
  id bigint generated always as identity primary key,
  unmatched_id uuid not null references public.unmatched_payments(id) on delete restrict,
  resolution text not null check(resolution in ('applied','refund_required','dismissed')),
  note text not null check(char_length(note) between 5 and 500),
  payment_id uuid,
  actor_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index unmatched_resolutions_parent_idx on public.unmatched_payment_resolutions(unmatched_id,created_at desc);
alter table public.unmatched_payment_resolutions enable row level security;
create policy unmatched_resolutions_read on public.unmatched_payment_resolutions for select to authenticated
using(exists(select 1 from public.unmatched_payments u where u.id=unmatched_id));
revoke all on public.unmatched_payment_resolutions from public,anon,authenticated;
grant select on public.unmatched_payment_resolutions to authenticated;

create or replace function public.record_unmatched_payment_evidence(
  p_domain text,p_school uuid,p_order text,p_invoice uuid,
  p_expected_amount numeric,p_expected_currency text,
  p_provider_amount numeric,p_provider_currency text,
  p_transid text,p_reference text,p_reason text,p_order_status text
) returns uuid language plpgsql security definer set search_path='' as $$
declare v public.unmatched_payments%rowtype; v_status text; v_complete boolean;
begin
  if p_expected_amount is null or p_expected_amount<=0 or p_expected_currency !~ '^[A-Z]{3}$' then
    raise exception 'Expected order evidence is invalid' using errcode='22023';
  end if;
  if p_provider_amount is not null and p_provider_amount<=0 then raise exception 'Provider amount is invalid' using errcode='22023'; end if;
  if p_provider_currency is not null and p_provider_currency !~ '^[A-Z]{3}$' then raise exception 'Provider currency is invalid' using errcode='22023'; end if;
  v_complete := p_provider_amount is not null and p_provider_currency is not null and coalesce(p_transid,p_reference) is not null;
  v_status := case when v_complete then 'provider_confirmed' when p_provider_amount is not null or p_provider_currency is not null or coalesce(p_transid,p_reference) is not null then 'partial_provider' else 'unverified' end;

  select * into v from public.unmatched_payments where domain=p_domain and order_id=p_order for update;
  if not found then
    insert into public.unmatched_payments(domain,school_id,order_id,invoice_id,amount,currency,
      expected_amount,expected_currency,provider_amount,provider_currency,gateway_transid,gateway_reference,
      reason,order_status_at_receipt,evidence_status,evidence_source,evidence_confirmed_at)
    values(p_domain,p_school,p_order,p_invoice,p_expected_amount,p_expected_currency,p_expected_amount,p_expected_currency,
      p_provider_amount,p_provider_currency,p_transid,p_reference,p_reason,p_order_status,v_status,'provider_api',case when v_complete then now() end)
    returning * into v;
  else
    if v.school_id<>p_school or v.expected_amount is distinct from p_expected_amount or btrim(v.expected_currency)<>p_expected_currency then
      raise exception 'Expected evidence conflicts with existing order' using errcode='22023';
    end if;
    if v.evidence_status='provider_confirmed' and v_complete and
       (v.provider_amount is distinct from p_provider_amount or btrim(v.provider_currency)<>p_provider_currency or
        (v.gateway_transid is not null and p_transid is not null and v.gateway_transid<>p_transid)) then
      v_status := 'provider_conflict';
      update public.unmatched_payments set evidence_status='provider_conflict',evidence_confirmed_at=null,
        evidence_note='Conflicting provider observations require review',seen_count=seen_count+1,last_seen_at=now() where id=v.id;
    elsif v.evidence_status='provider_confirmed' then
      update public.unmatched_payments set seen_count=seen_count+1,last_seen_at=now() where id=v.id;
      v_status := 'provider_confirmed';
    else
      update public.unmatched_payments set provider_amount=p_provider_amount,provider_currency=p_provider_currency,
        gateway_transid=coalesce(p_transid,gateway_transid),gateway_reference=coalesce(p_reference,gateway_reference),
        evidence_status=v_status,evidence_source='provider_api',evidence_confirmed_at=case when v_complete then now() end,
        evidence_note=null,seen_count=seen_count+1,last_seen_at=now() where id=v.id;
    end if;
  end if;
  insert into public.unmatched_payment_observations(unmatched_id,provider_amount,provider_currency,gateway_transid,gateway_reference,evidence_status)
  values(v.id,p_provider_amount,p_provider_currency,p_transid,p_reference,v_status);
  return v.id;
end $$;
revoke all on function public.record_unmatched_payment_evidence(text,uuid,text,uuid,numeric,text,numeric,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_unmatched_payment_evidence(text,uuid,text,uuid,numeric,text,numeric,text,text,text,text,text) to settlement_service;

-- Preserve the established settlement API while ensuring new verified callbacks carry
-- explicit provider provenance. Historical rows were deliberately not inferred.
create or replace function public.record_unmatched_payment(
  p_domain text,p_school uuid,p_order text,p_invoice uuid,p_amount numeric,p_currency text,
  p_transid text,p_reference text,p_reason text,p_order_status text
) returns uuid language sql security definer set search_path='' as $$
  select public.record_unmatched_payment_evidence(
    p_domain,p_school,p_order,p_invoice,p_amount,p_currency,p_amount,p_currency,
    p_transid,p_reference,p_reason,p_order_status
  )
$$;
revoke all on function public.record_unmatched_payment(text,uuid,text,uuid,numeric,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_unmatched_payment(text,uuid,text,uuid,numeric,text,text,text,text,text) to settlement_service;

-- Applying funds requires complete provider evidence; refund/dismiss remain manual review decisions.
create or replace function public.resolve_unmatched_payment(p_id uuid,p_resolution text,p_note text,p_payment_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_u public.unmatched_payments%rowtype; v_p public.payments%rowtype;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_resolution not in ('applied','refund_required','dismissed') then raise exception 'Invalid resolution' using errcode='22023'; end if;
  if char_length(btrim(coalesce(p_note,'')))<5 then raise exception 'A note of at least 5 characters is required' using errcode='22023'; end if;
  select * into v_u from public.unmatched_payments where id=p_id for update;
  if not found then raise exception 'Unmatched payment not found' using errcode='P0002'; end if;
  if v_u.status<>'pending_review' then raise exception 'Already resolved' using errcode='55000'; end if;
  if v_u.domain<>'school_fee' then raise exception 'Platform administrator workflow required' using errcode='42501'; end if;
  if not public.has_permission(v_u.school_id,'finance.record_payment') then raise exception 'Permission denied' using errcode='42501'; end if;
  if p_resolution='applied' then
    if v_u.evidence_status<>'provider_confirmed' or v_u.provider_amount is null or v_u.provider_currency is null then
      raise exception 'Provider amount and currency are not verified' using errcode='22023';
    end if;
    if p_payment_id is null then raise exception 'Provide the confirmed payment recorded for this charge' using errcode='22023'; end if;
    select * into v_p from public.payments where id=p_payment_id and school_id=v_u.school_id and status='confirmed' for update;
    if not found then raise exception 'Payment not found or not confirmed' using errcode='P0002'; end if;
    if v_p.amount<>v_u.provider_amount or btrim(v_p.currency)<>btrim(v_u.provider_currency) then raise exception 'Payment does not match verified provider evidence' using errcode='22023'; end if;
    if not exists(select 1 from public.payment_allocations a where a.school_id=v_u.school_id and a.payment_id=p_payment_id and a.invoice_id=v_u.invoice_id) then
      raise exception 'Payment does not belong to this invoice' using errcode='22023';
    end if;
    if exists(select 1 from public.unmatched_payments x where x.resolved_payment_id=p_payment_id and x.id<>p_id and x.status='applied') then
      raise exception 'Payment already used for another unmatched transaction' using errcode='22023';
    end if;
  end if;
  update public.unmatched_payments set status=p_resolution,resolved_by=auth.uid(),resolved_at=now(),resolution_note=btrim(p_note),
    resolved_payment_id=case when p_resolution='applied' then p_payment_id end where id=p_id;
  insert into public.unmatched_payment_resolutions(unmatched_id,resolution,note,payment_id,actor_id)
  values(p_id,p_resolution,btrim(p_note),case when p_resolution='applied' then p_payment_id end,auth.uid());
  perform public.write_audit(v_u.school_id,'payments.unmatched_resolved','unmatched_payments',p_id::text,
    jsonb_build_object('resolution',p_resolution,'domain',v_u.domain,'order',v_u.order_id,'evidence_status',v_u.evidence_status));
  return jsonb_build_object('status',p_resolution);
end $$;
revoke all on function public.resolve_unmatched_payment(uuid,text,text,uuid) from public,anon;
grant execute on function public.resolve_unmatched_payment(uuid,text,text,uuid) to authenticated;

create or replace function public.guard_unmatched_application_evidence() returns trigger language plpgsql set search_path='' as $$
begin
  if new.status='applied' and old.status is distinct from 'applied' and new.evidence_status<>'provider_confirmed' then
    raise exception 'Unmatched payment lacks confirmed provider evidence' using errcode='22023';
  end if; return new;
end $$;
drop trigger if exists guard_unmatched_application_evidence on public.unmatched_payments;
create trigger guard_unmatched_application_evidence before update of status on public.unmatched_payments for each row execute function public.guard_unmatched_application_evidence();

create or replace function public.resolve_unmatched_platform_review(p_id uuid,p_resolution text,p_note text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v public.unmatched_payments%rowtype;
begin
  if auth.uid() is null or not public.is_platform_admin() then raise exception 'Platform administrator access required' using errcode='42501'; end if;
  if p_resolution not in ('refund_required','dismissed') or char_length(btrim(coalesce(p_note,'')))<5 then raise exception 'Invalid resolution' using errcode='22023'; end if;
  select * into v from public.unmatched_payments where id=p_id and domain='platform_subscription' for update;
  if not found then raise exception 'Unmatched platform payment not found' using errcode='P0002'; end if;
  if v.status<>'pending_review' then raise exception 'Already resolved' using errcode='55000'; end if;
  update public.unmatched_payments set status=p_resolution,resolved_by=auth.uid(),resolved_at=now(),resolution_note=btrim(p_note) where id=p_id;
  insert into public.unmatched_payment_resolutions(unmatched_id,resolution,note,actor_id) values(p_id,p_resolution,btrim(p_note),auth.uid());
  perform public.write_platform_audit('payments.unmatched_resolved',v.school_id,p_id::text);
  return jsonb_build_object('status',p_resolution);
end $$;
revoke all on function public.resolve_unmatched_platform_review(uuid,text,text) from public,anon;
grant execute on function public.resolve_unmatched_platform_review(uuid,text,text) to authenticated;
