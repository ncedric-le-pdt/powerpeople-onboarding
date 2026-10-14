-- EIN-02 corrections (additive, forward-only; follows 20261029090000_submission_receipts.sql):
--   1) rollout boundary: automatic receipt generation only for submissions created AFTER the feature
--      became active; historical snapshot-holders need a separate, recorded, authorized decision
--   2) safe erasure integration point: an applicant can only be deleted once its private storage
--      objects (receipts and documents) are gone - no orphaned receipt, no weakening of immutability
--   3) Exportverlauf: office_get_zvoove_export_attempt lists receipt exports individually
set local lock_timeout = '5s';

-- =======================================================================
-- 1) Rollout boundary
-- =======================================================================
-- Applying this migration does NOT activate anything: the table starts empty and, without a boundary row,
-- nothing is automatically eligible (fail closed). The boundary is established by the explicit, service-role
-- operation activate_receipt_rollout() during the production cutover and records the actual activation time.
-- One immutable row: it can be created once and never moved.
create table public.submission_receipt_rollout (
  singleton boolean primary key default true check (singleton),
  active_since timestamptz not null,
  created_at timestamptz not null default now()
);

-- Controlled activation (service role only; run once at cutover, see docs/submission-receipt.md).
-- Idempotent: a second call returns the existing boundary unchanged (activated_now = false).
create function public.activate_receipt_rollout()
returns table (active_since timestamptz, activated_now boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_inserted integer;
begin
  insert into public.submission_receipt_rollout as r (active_since) values (pg_catalog.now())
  on conflict (singleton) do nothing;
  get diagnostics v_inserted = row_count;
  return query select r.active_since, v_inserted = 1 from public.submission_receipt_rollout r;
end;
$$;
revoke all on function public.activate_receipt_rollout() from public, anon, authenticated;
grant execute on function public.activate_receipt_rollout() to service_role;

-- Health check: null while the rollout is inactive.
create function public.receipt_rollout_status()
returns timestamptz
language sql stable security definer set search_path = '' as $$
  select r.active_since from public.submission_receipt_rollout r
$$;
revoke all on function public.receipt_rollout_status() from public, anon, authenticated;
grant execute on function public.receipt_rollout_status() to service_role;

create function public.guard_receipt_rollout_immutable()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'receipt rollout boundary is immutable' using errcode = 'P0003';
end;
$$;
revoke all on function public.guard_receipt_rollout_immutable() from public, anon, authenticated, service_role;
create trigger guard_receipt_rollout_immutable
  before update or delete on public.submission_receipt_rollout
  for each row execute function public.guard_receipt_rollout_immutable();
create trigger guard_receipt_rollout_no_truncate
  before truncate on public.submission_receipt_rollout
  for each statement execute function public.guard_receipt_rollout_immutable();

alter table public.submission_receipt_rollout enable row level security;
revoke all on table public.submission_receipt_rollout from public, anon, authenticated, service_role;
grant select (active_since) on public.submission_receipt_rollout to service_role;

-- The recorded decision to generate a receipt for ONE historical submission (who, why, when).
create table public.submission_receipt_historical_authorizations (
  applicant_id uuid primary key references public.applicants (id) on delete cascade,
  authorized_by uuid not null,
  reason text not null check (char_length(btrim(reason)) between 5 and 1000),
  created_at timestamptz not null default now()
);
create trigger guard_receipt_historical_authorizations_immutable
  before update on public.submission_receipt_historical_authorizations
  for each row execute function public.guard_receipt_rollout_immutable();
alter table public.submission_receipt_historical_authorizations enable row level security;
revoke all on table public.submission_receipt_historical_authorizations from public, anon, authenticated, service_role;
grant select (applicant_id, created_at) on public.submission_receipt_historical_authorizations to service_role;

-- Single definition of "may a receipt be generated for this submission without further decision".
create function public.internal_receipt_generation_allowed(p_submission_id uuid)
returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.applicant_submissions s
    where s.id = p_submission_id
      and (
        s.created_at >= (select r.active_since from public.submission_receipt_rollout r)
        or exists (select 1 from public.submission_receipt_historical_authorizations h where h.applicant_id = s.applicant_id)
      )
  )
$$;
revoke all on function public.internal_receipt_generation_allowed(uuid) from public, anon, authenticated, service_role;

create function public.authorize_historical_receipt_generation(
  p_applicant_id uuid,
  p_authorized_by uuid,
  p_reason text
)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_sub public.applicant_submissions%rowtype;
begin
  if p_applicant_id is null or p_authorized_by is null or p_reason is null
     or char_length(btrim(p_reason)) not between 5 and 1000 then
    raise exception 'applicant, authorizing user and a reason of 5-1000 characters are required' using errcode = 'P0004';
  end if;
  -- The authorizing user must be an Office user of the applicant's branch.
  if not exists (
    select 1 from public.office_users u
    join public.applicant_profiles p on p.applicant_id = p_applicant_id and p.branch = u.branch
    where u.id = p_authorized_by
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;
  select s.* into v_sub from public.applicant_submissions s where s.applicant_id = p_applicant_id;
  if not found then
    raise exception 'no submission evidence exists; nothing can be generated' using errcode = 'P0003';
  end if;
  insert into public.submission_receipt_historical_authorizations (applicant_id, authorized_by, reason)
  values (p_applicant_id, p_authorized_by, btrim(p_reason))
  on conflict (applicant_id) do nothing;
end;
$$;
revoke all on function public.authorize_historical_receipt_generation(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.authorize_historical_receipt_generation(uuid, uuid, text) to service_role;

-- claim: unchanged except for the eligibility gate (new outcome 'historical_not_authorized'; no row is created)
create or replace function public.claim_submission_receipt_generation(
  p_applicant_id uuid,
  p_manual boolean default false
)
returns table (
  outcome text,
  receipt_id uuid,
  claim_token uuid,
  submission_id uuid,
  snapshot_sha256 text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub public.applicant_submissions%rowtype;
  v_rec public.submission_receipts%rowtype;
  v_token uuid;
begin
  if p_applicant_id is null then
    raise exception 'applicant is required' using errcode = 'P0004';
  end if;

  select s.* into v_sub from public.applicant_submissions s where s.applicant_id = p_applicant_id;
  if not found then
    return query select 'no_submission'::text, null::uuid, null::uuid, null::uuid, null::text;
    return;
  end if;

  select r.* into v_rec from public.submission_receipts r where r.submission_id = v_sub.id;
  if not found and not public.internal_receipt_generation_allowed(v_sub.id) then
    return query select 'historical_not_authorized'::text, null::uuid, null::uuid, v_sub.id, null::text;
    return;
  end if;

  insert into public.submission_receipts (applicant_id, submission_id, snapshot_sha256)
  values (v_sub.applicant_id, v_sub.id, v_sub.snapshot_sha256)
  on conflict on constraint submission_receipts_submission_id_key do nothing;

  select r.* into v_rec from public.submission_receipts r where r.submission_id = v_sub.id for update;

  if v_rec.status = 'finalized' then
    return query select 'already_finalized'::text, v_rec.id, null::uuid, v_rec.submission_id, v_rec.snapshot_sha256;
    return;
  end if;

  if v_rec.status = 'generating' and v_rec.lease_expires_at > pg_catalog.now() then
    return query select 'in_progress'::text, v_rec.id, null::uuid, v_rec.submission_id, v_rec.snapshot_sha256;
    return;
  end if;

  if not coalesce(p_manual, false) then
    if v_rec.attempt_count >= 5 then
      return query select 'exhausted'::text, v_rec.id, null::uuid, v_rec.submission_id, v_rec.snapshot_sha256;
      return;
    end if;
    if v_rec.status <> 'generating'
       and v_rec.last_attempt_at is not null
       and v_rec.last_attempt_at > pg_catalog.now()
             - pg_catalog.make_interval(mins => least(power(2, v_rec.attempt_count)::integer, 60)) then
      return query select 'backoff'::text, v_rec.id, null::uuid, v_rec.submission_id, v_rec.snapshot_sha256;
      return;
    end if;
  end if;

  v_token := gen_random_uuid();
  update public.submission_receipts r
  set status = 'generating',
      claim_token = v_token,
      lease_expires_at = pg_catalog.now() + interval '5 minutes',
      attempt_count = r.attempt_count + 1,
      last_attempt_at = pg_catalog.now(),
      failure_code = null
  where r.id = v_rec.id;

  return query select 'claimed'::text, v_rec.id, v_token, v_rec.submission_id, v_rec.snapshot_sha256;
end;
$$;

-- sweep: same as before plus the rollout boundary (historical snapshot-holders are never listed)
create or replace function public.list_submission_receipts_needing_generation(
  p_limit integer default 20,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select s.applicant_id
  from public.applicant_submissions s
  left join public.submission_receipts r on r.submission_id = s.id
  where (p_applicant_ids is null or s.applicant_id = any (p_applicant_ids))
    and public.internal_receipt_generation_allowed(s.id)
    and (r.id is null
         or (r.status in ('pending', 'failed')
             and r.attempt_count < 5
             and (r.last_attempt_at is null
                  or r.last_attempt_at <= pg_catalog.now()
                       - pg_catalog.make_interval(mins => least(power(2, r.attempt_count)::integer, 60))))
         or (r.status = 'generating' and r.lease_expires_at <= pg_catalog.now() and r.attempt_count < 5))
  order by s.submitted_at, s.id
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
$$;

-- view: a historical submission without receipt and without decision is 'not_available'
create or replace function public.internal_submission_receipt_view(p_applicant_id uuid)
returns table (
  state text, receipt_id uuid, submission_id uuid, submitted_at timestamptz, evidence_level text,
  form_version text, snapshot_sha256 text, generator_version text, finalized_at timestamptz,
  byte_size integer, pdf_sha256 text, storage_path text, attempt_count integer, failure_code text,
  lease_expired boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    case when r.id is null and not public.internal_receipt_generation_allowed(s.id) then 'not_available'
         when r.id is null then 'pending'
         else r.status end,
    r.id, s.id, s.submitted_at, s.evidence_level, s.form_version, s.snapshot_sha256,
    r.generator_version, r.finalized_at, r.byte_size, r.pdf_sha256, r.storage_path,
    coalesce(r.attempt_count, 0), r.failure_code,
    coalesce(r.status = 'generating' and r.lease_expires_at <= pg_catalog.now(), false)
  from public.applicant_submissions s
  left join public.submission_receipts r on r.submission_id = s.id
  where s.applicant_id = p_applicant_id
$$;
revoke all on function public.internal_submission_receipt_view(uuid) from public, anon, authenticated, service_role;

-- =======================================================================
-- 2) Erasure integration point
-- =======================================================================
-- The ONLY database path that deletes a whole applicant on purpose. Receipt immutability is
-- untouched: the guarded cascade (applicant gone) is still the only way a receipt row disappears.
-- This function refuses while any private storage object of the applicant remains, so a successful
-- deletion can never leave an orphaned receipt (or document) object behind. Export evidence that
-- references the applicant's documents/receipts keeps blocking deletion (foreign keys RESTRICT):
-- that is a retention decision, not something to bypass here. service_role only; no application
-- screen calls it - it is for a reviewed erasure procedure (lib/receipt/receipt-erasure.ts).
create function public.delete_applicant_after_storage_cleanup(p_applicant_id uuid)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_applicant_id is null or not exists (select 1 from public.applicants a where a.id = p_applicant_id) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from storage.objects o
    where o.bucket_id = 'submission-receipts' and o.name like p_applicant_id::text || '/%'
  ) or exists (
    select 1
    from public.applicant_documents d
    join storage.objects o on o.bucket_id = 'applicant-documents' and o.name = d.storage_path
    where d.applicant_id = p_applicant_id
  ) then
    raise exception 'private storage objects of this applicant still exist' using errcode = 'P0003';
  end if;

  delete from public.applicants where id = p_applicant_id;
end;
$$;
revoke all on function public.delete_applicant_after_storage_cleanup(uuid) from public, anon, authenticated;
grant execute on function public.delete_applicant_after_storage_cleanup(uuid) to service_role;

-- =======================================================================
-- 3) Exportverlauf: receipt exports individually
-- =======================================================================
-- Same function, same signature and shape; the document list now also includes receipt rows
-- (document_type 'submission_receipt'), which the previous inner join silently dropped. The returned keys are
-- exactly the reviewed whitelist (tests pin it): nothing is added.
create or replace function public.office_get_zvoove_export_attempt(
  p_attempt_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (attempt jsonb)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  select jsonb_build_object(
    'attempt_id', a.id,
    'created_at', a.created_at,
    'resolved_at', a.resolved_at,
    'status', a.status,
    'scope', a.scope,
    'personalnummer', a.personalnummer,
    'error_code', a.error_code,
    'attempted_fields', a.attempted_fields,
    'actor_name', u.full_name,
    'documents', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'document_export_id', d.id,
            'document_type', case when d.submission_receipt_id is not null then 'submission_receipt' else ad.document_type end,
            'document_route', d.document_route,
            'status', d.status,
            'error_code', d.error_code,
            'error_http_status', d.error_http_status,
            'created_at', d.created_at
          )
          order by d.created_at asc, d.id asc
        )
        from public.applicant_zvoove_document_exports d
        left join public.applicant_documents ad on ad.id = d.applicant_document_id
        where d.export_attempt_id = a.id
      ),
      '[]'::jsonb
    )
  )
  from public.applicant_zvoove_export_attempts a
  join public.applicant_profiles p on p.applicant_id = a.applicant_id
  left join public.office_users u on u.id = a.initiated_by
  where a.id = p_attempt_id
    and p.branch = p_office_branch;
end;
$$;
