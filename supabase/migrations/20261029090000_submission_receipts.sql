-- EIN-02: stored Einreichungsnachweis (PDF) per immutable submission snapshot.
--
-- Adds, additively and forward-only:
--   1) the private storage bucket `submission-receipts` (PDF only)
--   2) public.submission_receipts       one row per submission snapshot: generation lifecycle
--                                       (pending -> generating -> finalized | failed) and, once
--                                       finalized, the immutable stored PDF (path, SHA-256, size)
--   3) generation RPCs                  claim (lease-fenced) / finalize / fail / sweep list
--   4) read RPCs                        office_get_submission_receipt (branch-checked) and
--                                       lohn_get_submission_receipt (exported-state-checked)
--   5) Zvoove export evidence           applicant_zvoove_document_exports may now reference a
--                                       receipt instead of an applicant document (exactly one of the
--                                       two), plus receipt-specific record / resolve RPCs
--
-- The receipt is NOT an applicant document: it never enters applicant_documents, so it can never
-- count as an uploaded or required applicant document and never changes reminders, completion or
-- the Lohn "new documents" count.
--
-- Retention: a receipt is evidence of what the applicant submitted. It disappears only with the
-- whole applicant (guarded cascade, like the snapshot it belongs to). While a Zvoove export row
-- references it (ON DELETE RESTRICT, like documents) the applicant cannot be deleted without a
-- deliberate, reviewed procedure. The stored object itself is NOT removed by that cascade; erasure
-- must delete the storage object too. No retention period is invented here (business decision).

set local lock_timeout = '5s';

-- =======================================================================
-- 1) Private bucket
-- =======================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('submission-receipts', 'submission-receipts', false, 5242880, array['application/pdf'])
on conflict (id) do nothing;
-- As for applicant-documents: no storage.objects policy. Only the service role (server code) reads
-- or writes this bucket; browsers never receive a storage path or a storage URL.

-- =======================================================================
-- 2) submission_receipts
-- =======================================================================
create table public.submission_receipts (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  -- Exactly one receipt per snapshot, ever (also the concurrency guard for creation).
  submission_id uuid not null unique references public.applicant_submissions (id) on delete cascade,
  -- Copy of applicant_submissions.snapshot_sha256: the receipt names the exact evidence it renders.
  snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending'
    check (status in ('pending', 'generating', 'finalized', 'failed')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  -- Lease fencing: only the holder of the current claim_token can finalize or fail an attempt.
  claim_token uuid,
  lease_expires_at timestamptz,
  last_attempt_at timestamptz,
  -- Closed vocabulary; never free text, never a value from the snapshot.
  failure_code text
    check (failure_code in ('snapshot_unavailable', 'snapshot_integrity', 'render_failed',
                            'storage_failed', 'finalize_failed', 'unexpected')),
  generator_version text check (generator_version is null or btrim(generator_version) <> ''),
  storage_path text,
  pdf_sha256 text check (pdf_sha256 is null or pdf_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer check (byte_size is null or byte_size > 0),
  finalized_at timestamptz,
  created_at timestamptz not null default now(),
  constraint submission_receipts_finalized_complete check (
    (status = 'finalized')
      = (storage_path is not null and pdf_sha256 is not null and byte_size is not null
         and generator_version is not null and finalized_at is not null)),
  constraint submission_receipts_open_has_no_object check (
    status = 'finalized'
      or (storage_path is null and pdf_sha256 is null and byte_size is null and finalized_at is null)),
  constraint submission_receipts_finalized_no_lease check (
    status <> 'finalized' or (claim_token is null and lease_expires_at is null and failure_code is null)),
  constraint submission_receipts_generating_has_lease check (
    status <> 'generating' or (claim_token is not null and lease_expires_at is not null)),
  constraint submission_receipts_failed_has_code check ((status = 'failed') = (failure_code is not null))
);
create index idx_submission_receipts_applicant on public.submission_receipts (applicant_id);
create index idx_submission_receipts_open on public.submission_receipts (status, last_attempt_at)
  where status <> 'finalized';

-- A finalized receipt is evidence: never updated, never deleted except as part of deleting the whole
-- applicant (foreign-key cascade, nested trigger, parent already gone). A receipt that is not yet
-- finalized may only change through the RPCs below (no table grant exists), but the guard also
-- refuses everything except the lifecycle transitions those RPCs perform.
create function public.guard_submission_receipt_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    if not exists (select 1 from public.applicants a where a.id = old.applicant_id) then
      return old;
    end if;
  end if;

  if tg_op = 'UPDATE' and old.status <> 'finalized'
     and new.id = old.id and new.applicant_id = old.applicant_id and new.submission_id = old.submission_id
     and new.snapshot_sha256 = old.snapshot_sha256 and new.created_at = old.created_at then
    return new;
  end if;

  raise exception 'submission receipt is immutable' using errcode = 'P0003';
end;
$$;

revoke all on function public.guard_submission_receipt_immutable() from public, anon, authenticated, service_role;

create trigger guard_submission_receipts_immutable
  before update or delete on public.submission_receipts
  for each row execute function public.guard_submission_receipt_immutable();
create trigger guard_submission_receipts_no_truncate
  before truncate on public.submission_receipts
  for each statement execute function public.guard_submission_receipt_immutable();

alter table public.submission_receipts enable row level security;
revoke all on table public.submission_receipts from public, anon, authenticated, service_role;
-- Metadata only. storage_path and pdf_sha256 are returned by the authorizing RPCs below.
grant select (id, applicant_id, submission_id, status, attempt_count, failure_code, generator_version,
              byte_size, finalized_at, last_attempt_at, created_at)
  on public.submission_receipts to service_role;

-- =======================================================================
-- 3) Generation RPCs (service_role only)
-- =======================================================================
-- Automatic attempts are bounded (5) with exponential backoff; a manual (Office) attempt ignores the
-- bound and the backoff but never steals a live lease.
create function public.claim_submission_receipt_generation(
  p_applicant_id uuid,
  p_manual boolean default false
)
returns table (
  outcome text,                 -- claimed | already_finalized | in_progress | backoff | exhausted | no_submission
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
    -- An interrupted attempt (expired lease) has already waited out its lease: no further backoff.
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

create function public.finalize_submission_receipt(
  p_receipt_id uuid,
  p_claim_token uuid,
  p_storage_path text,
  p_pdf_sha256 text,
  p_byte_size integer,
  p_generator_version text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rec public.submission_receipts%rowtype;
begin
  if p_receipt_id is null or p_claim_token is null or p_storage_path is null or p_pdf_sha256 is null
     or p_byte_size is null or p_generator_version is null then
    raise exception 'all parameters are required' using errcode = 'P0004';
  end if;

  select r.* into v_rec
  from public.submission_receipts r
  where r.id = p_receipt_id and r.status = 'generating' and r.claim_token = p_claim_token
  for update;

  if not found then
    raise exception 'receipt claim not found or already settled' using errcode = 'P0002';
  end if;

  if p_storage_path not like v_rec.applicant_id::text || '/%' or p_storage_path not like '%.pdf' then
    raise exception 'storage path does not belong to the applicant' using errcode = 'P0004';
  end if;

  update public.submission_receipts r
  set status = 'finalized',
      storage_path = p_storage_path,
      pdf_sha256 = p_pdf_sha256,
      byte_size = p_byte_size,
      generator_version = p_generator_version,
      finalized_at = pg_catalog.now(),
      claim_token = null,
      lease_expires_at = null,
      failure_code = null
  where r.id = v_rec.id;
end;
$$;

create function public.fail_submission_receipt_generation(
  p_receipt_id uuid,
  p_claim_token uuid,
  p_failure_code text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_receipt_id is null or p_claim_token is null or p_failure_code is null then
    raise exception 'all parameters are required' using errcode = 'P0004';
  end if;

  update public.submission_receipts r
  set status = 'failed', failure_code = p_failure_code, claim_token = null, lease_expires_at = null
  where r.id = p_receipt_id and r.status = 'generating' and r.claim_token = p_claim_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- Sweep: submissions whose receipt does not exist yet, or is pending/failed within the automatic
-- bound and past its backoff, or whose lease expired (interrupted attempt). Oldest first.
create function public.list_submission_receipts_needing_generation(
  p_limit integer default 20,
  p_applicant_ids uuid[] default null      -- optional scope for a targeted run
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

-- =======================================================================
-- 4) Read RPCs
-- =======================================================================
-- Shared by Office and Lohn. `state` is the receipt's lifecycle state as the UI shows it:
--   not_available  the applicant has no snapshot (submitted before the evidence model): no receipt
--                  can or will exist (never reconstructed from current profile data)
--   pending / generating / failed / finalized
create function public.internal_submission_receipt_view(p_applicant_id uuid)
returns table (
  state text,
  receipt_id uuid,
  submission_id uuid,
  submitted_at timestamptz,
  evidence_level text,
  form_version text,
  snapshot_sha256 text,
  generator_version text,
  finalized_at timestamptz,
  byte_size integer,
  pdf_sha256 text,
  storage_path text,
  attempt_count integer,
  failure_code text,
  lease_expired boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    case when r.id is null then 'pending' else r.status end,
    r.id,
    s.id,
    s.submitted_at,
    s.evidence_level,
    s.form_version,
    s.snapshot_sha256,
    r.generator_version,
    r.finalized_at,
    r.byte_size,
    r.pdf_sha256,
    r.storage_path,
    coalesce(r.attempt_count, 0),
    r.failure_code,
    coalesce(r.status = 'generating' and r.lease_expires_at <= pg_catalog.now(), false)
  from public.applicant_submissions s
  left join public.submission_receipts r on r.submission_id = s.id
  where s.applicant_id = p_applicant_id
$$;

revoke all on function public.internal_submission_receipt_view(uuid) from public, anon, authenticated, service_role;

create function public.office_get_submission_receipt(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  state text,
  receipt_id uuid,
  submission_id uuid,
  submitted_at timestamptz,
  evidence_level text,
  form_version text,
  snapshot_sha256 text,
  generator_version text,
  finalized_at timestamptz,
  byte_size integer,
  pdf_sha256 text,
  storage_path text,
  attempt_count integer,
  failure_code text,
  lease_expired boolean,
  export_state text,
  target_resource_type text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_resource_type text;
  v_resource_id text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  select l.resource_type, l.zvoove_resource_id into v_resource_type, v_resource_id
  from public.zvoove_links l where l.applicant_id = p_applicant_id;

  return query
  select
    v.state, v.receipt_id, v.submission_id, v.submitted_at, v.evidence_level, v.form_version,
    v.snapshot_sha256, v.generator_version, v.finalized_at, v.byte_size, v.pdf_sha256, v.storage_path,
    v.attempt_count, v.failure_code, v.lease_expired,
    case
      when v.receipt_id is null then 'not_exported'
      when exists (select 1 from public.applicant_zvoove_document_exports e
                   where e.submission_receipt_id = v.receipt_id
                     and e.resolved_resource_type = v_resource_type and e.resolved_resource_id = v_resource_id
                     and e.status = 'success') then 'exported'
      when exists (select 1 from public.applicant_zvoove_document_exports e
                   where e.submission_receipt_id = v.receipt_id
                     and e.resolved_resource_type = v_resource_type and e.resolved_resource_id = v_resource_id
                     and e.status = 'reconciliation_required') then 'reconciliation_required'
      when (select e.status from public.applicant_zvoove_document_exports e
            where e.submission_receipt_id = v.receipt_id
              and e.resolved_resource_type = v_resource_type and e.resolved_resource_id = v_resource_id
            order by e.created_at desc, e.id desc limit 1) = 'failed' then 'failed'
      else 'not_exported'
    end,
    v_resource_type
  from public.internal_submission_receipt_view(p_applicant_id) v;

  if not found then
    -- No snapshot: nothing to show or generate.
    return query select 'not_available'::text, null::uuid, null::uuid, null::timestamptz, null::text, null::text,
      null::text, null::text, null::timestamptz, null::integer, null::text, null::text, 0, null::text,
      false, 'not_exported'::text, v_resource_type;
  end if;
end;
$$;

-- Lohn sees the receipt through the SAME lifecycle as every other Lohn document: the applicant must
-- be a Lohn work item of the caller's branch (workflow status 'exported'), exactly the predicate
-- lohn_get_applicant_review uses. Anything else is P0002, indistinguishable from "does not exist".
create function public.lohn_get_submission_receipt(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  state text,
  receipt_id uuid,
  submission_id uuid,
  submitted_at timestamptz,
  evidence_level text,
  form_version text,
  snapshot_sha256 text,
  generator_version text,
  finalized_at timestamptz,
  byte_size integer,
  pdf_sha256 text,
  storage_path text,
  attempt_count integer,
  failure_code text,
  lease_expired boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if not exists (
    select 1 from public.internal_lohn_review_states(v_branch) s where s.applicant_id = p_applicant_id
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  return query select * from public.internal_submission_receipt_view(p_applicant_id);

  if not found then
    return query select 'not_available'::text, null::uuid, null::uuid, null::timestamptz, null::text, null::text,
      null::text, null::text, null::timestamptz, null::integer, null::text, null::text, 0, null::text, false;
  end if;
end;
$$;

-- =======================================================================
-- 5) Zvoove export evidence for receipts
-- =======================================================================
alter table public.applicant_zvoove_document_exports
  alter column applicant_document_id drop not null,
  add column submission_receipt_id uuid references public.submission_receipts (id) on delete restrict;

-- Explicit invariant: a row is evidence for exactly one thing, an applicant document OR a receipt.
alter table public.applicant_zvoove_document_exports
  add constraint applicant_zvoove_document_exports_exactly_one_subject
    check ((applicant_document_id is not null) <> (submission_receipt_id is not null)),
  add constraint applicant_zvoove_document_exports_receipt_route
    check (submission_receipt_id is null or document_route = 'PE');

-- Same settled-identity rule as documents: at most one success / reconciliation_required row per
-- exact (receipt, content checksum, resolved target, route).
create unique index applicant_zvoove_document_exports_receipt_settled_identity_key
  on public.applicant_zvoove_document_exports
    (submission_receipt_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route)
  where submission_receipt_id is not null and status in ('success', 'reconciliation_required');
create index idx_applicant_zvoove_document_exports_receipt_id
  on public.applicant_zvoove_document_exports (submission_receipt_id)
  where submission_receipt_id is not null;

grant select (submission_receipt_id) on public.applicant_zvoove_document_exports to service_role;

-- Receipt twin of zvoove_export_record_document_result (same claim fencing). Additionally the
-- recorded checksum must be the finalized receipt's own stored SHA-256: an export row can only
-- ever describe the exact immutable PDF.
create function public.zvoove_export_record_receipt_result(
  p_claim_token uuid,
  p_applicant_id uuid,
  p_submission_receipt_id uuid,
  p_sha256_checksum text,
  p_resolved_resource_type text,
  p_resolved_resource_id text,
  p_document_route text,
  p_status text,
  p_error_code text default null,
  p_error_http_status integer default null,
  p_zvoove_kontakt_id integer default null,
  p_zvoove_contact_id integer default null,
  p_zvoove_contact_db_id integer default null,
  p_failure_stage text default null,
  p_file_size_bytes integer default null
)
returns table (id uuid, status text, created_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt_id uuid;
  v_new_id uuid;
  v_new_status text;
  v_new_created_at timestamptz;
begin
  if p_claim_token is null or p_applicant_id is null or p_submission_receipt_id is null then
    raise exception 'p_claim_token, p_applicant_id and p_submission_receipt_id are required' using errcode = 'P0004';
  end if;
  if p_status not in ('success', 'failed', 'reconciliation_required') then
    raise exception 'invalid document export status: %', p_status using errcode = 'P0004';
  end if;
  if p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;
  if p_sha256_checksum !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256_checksum must be a 64-character lowercase hex digest' using errcode = 'P0004';
  end if;
  if p_document_route is distinct from 'PE' then
    raise exception 'a receipt can only be exported on route PE' using errcode = 'P0004';
  end if;
  if p_status = 'success' and (p_error_code is not null or p_error_http_status is not null or p_failure_stage is not null) then
    raise exception 'success rows must not carry error_code, error_http_status or failure_stage' using errcode = 'P0004';
  end if;
  if p_error_http_status is not null and (p_error_http_status < 100 or p_error_http_status > 599) then
    raise exception 'error_http_status must be between 100 and 599' using errcode = 'P0004';
  end if;
  if p_failure_stage is not null
     and p_failure_stage not in ('precheck', 'contact_lookup', 'contact_create', 'file_listing', 'file_upload', 'file_readback') then
    raise exception 'invalid failure_stage: %', p_failure_stage using errcode = 'P0004';
  end if;
  if p_file_size_bytes is not null and p_file_size_bytes < 0 then
    raise exception 'file_size_bytes must not be negative' using errcode = 'P0004';
  end if;

  select att.id into v_attempt_id
  from public.applicant_zvoove_export_attempts att
  join public.zvoove_links l on l.applicant_id = att.applicant_id
  where att.applicant_id = p_applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
    and l.export_claim_token = p_claim_token
  for update of att;

  if not found then
    raise exception 'export claim not found, already finalized, or does not match applicant' using errcode = 'P0002';
  end if;

  if not exists (
    select 1 from public.submission_receipts r
    where r.id = p_submission_receipt_id and r.applicant_id = p_applicant_id
      and r.status = 'finalized' and r.pdf_sha256 = p_sha256_checksum
  ) then
    raise exception 'finalized receipt with this checksum not found for applicant' using errcode = 'P0002';
  end if;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, submission_receipt_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, error_code, error_http_status, failure_stage, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_submission_receipt_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    p_status, p_error_code, p_error_http_status, p_failure_stage, p_file_size_bytes, now()
  )
  returning applicant_zvoove_document_exports.id, applicant_zvoove_document_exports.status,
            applicant_zvoove_document_exports.resolved_at
  into v_new_id, v_new_status, v_new_created_at;

  return query select v_new_id, v_new_status, v_new_created_at;
end;
$$;

-- Receipt twin of zvoove_resolve_document_export_by_evidence (same guards, same outcomes).
create function public.zvoove_resolve_receipt_export_by_evidence(
  p_claim_token uuid,
  p_applicant_id uuid,
  p_submission_receipt_id uuid,
  p_sha256_checksum text,
  p_resolved_resource_type text,
  p_resolved_resource_id text,
  p_document_route text,
  p_resolved_by uuid,
  p_outcome text,
  p_note text,
  p_zvoove_kontakt_id integer default null,
  p_zvoove_contact_id integer default null,
  p_zvoove_contact_db_id integer default null
)
returns table (resolution text, document_export_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_note text;
  v_attempt_id uuid;
  v_row public.applicant_zvoove_document_exports%rowtype;
  v_new_id uuid;
begin
  if p_claim_token is null or p_applicant_id is null or p_submission_receipt_id is null
     or p_resolved_by is null or p_outcome is null or p_note is null
     or p_resolved_resource_type is null or p_resolved_resource_id is null or p_document_route is null then
    raise exception 'all identifying parameters and a note are required' using errcode = 'P0004';
  end if;
  if p_outcome not in ('attested_absent', 'adopted_existing') then
    raise exception 'invalid resolution outcome: %', p_outcome using errcode = 'P0004';
  end if;
  if p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;
  if p_sha256_checksum is null or p_sha256_checksum !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256_checksum must be a 64-character lowercase hex digest' using errcode = 'P0004';
  end if;

  v_note := btrim(p_note);
  if v_note = '' then
    raise exception 'resolution note must not be blank' using errcode = 'P0004';
  end if;
  if char_length(v_note) > 1000 then
    raise exception 'resolution note is too long' using errcode = 'P0004';
  end if;
  if p_outcome = 'adopted_existing' and (p_zvoove_contact_id is null or p_zvoove_contact_db_id is null) then
    raise exception 'adopting an existing file needs its identifiers' using errcode = 'P0004';
  end if;
  if p_outcome = 'attested_absent'
     and (p_zvoove_contact_id is not null or p_zvoove_contact_db_id is not null or p_zvoove_kontakt_id is not null) then
    raise exception 'an absence attestation must not carry file identifiers' using errcode = 'P0004';
  end if;
  if p_resolved_resource_type = 'employee' and p_zvoove_kontakt_id is not null then
    raise exception 'employees have no Kontakt' using errcode = 'P0004';
  end if;

  select att.id into v_attempt_id
  from public.applicant_zvoove_export_attempts att
  join public.zvoove_links l on l.applicant_id = att.applicant_id
  where att.applicant_id = p_applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
    and att.scope = 'documents_only'
    and att.initiated_by = p_resolved_by
    and l.export_claim_token = p_claim_token
  for update of att;

  if not found then
    raise exception 'export claim not found, already finalized, or not held by this user' using errcode = 'P0002';
  end if;

  if not exists (
    select 1
    from public.office_users u
    join public.applicant_profiles p on p.applicant_id = p_applicant_id and p.branch = u.branch
    where u.id = p_resolved_by
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  if not exists (
    select 1 from public.zvoove_links l
    where l.applicant_id = p_applicant_id
      and l.resource_type = p_resolved_resource_type
      and l.zvoove_resource_id = p_resolved_resource_id
  ) then
    raise exception 'target is not the applicant''s current Zvoove link' using errcode = 'P0003';
  end if;

  select e.* into v_row
  from public.applicant_zvoove_document_exports e
  join public.submission_receipts r on r.id = e.submission_receipt_id and r.applicant_id = p_applicant_id
  where e.submission_receipt_id = p_submission_receipt_id
    and e.sha256_checksum = p_sha256_checksum
    and e.resolved_resource_type = p_resolved_resource_type
    and e.resolved_resource_id = p_resolved_resource_id
    and e.document_route = p_document_route
    and e.status = 'reconciliation_required'
  for update of e;

  if not found then
    raise exception 'receipt export is not awaiting reconciliation' using errcode = 'P0003';
  end if;

  if p_outcome = 'attested_absent' then
    if v_row.zvoove_contact_id is not null or v_row.zvoove_contact_db_id is not null then
      raise exception 'receipt export references a Zvoove file and cannot be released' using errcode = 'P0003';
    end if;
    if v_row.created_at > now() - interval '10 minutes' then
      raise exception 'uncertain export is too recent to be treated as absent' using errcode = 'P0006';
    end if;

    update public.applicant_zvoove_document_exports e
    set status = 'failed',
        reconciliation_resolved_at = now(),
        reconciliation_resolved_by = p_resolved_by,
        reconciliation_note = v_note,
        reconciliation_outcome = 'attested_absent'
    where e.id = v_row.id;

    return query select 'released'::text, v_row.id;
    return;
  end if;

  if (v_row.zvoove_contact_id is not null and v_row.zvoove_contact_id <> p_zvoove_contact_id)
     or (v_row.zvoove_contact_db_id is not null and v_row.zvoove_contact_db_id <> p_zvoove_contact_db_id) then
    raise exception 'supplied file does not match the file recorded for this export' using errcode = 'P0003';
  end if;

  update public.applicant_zvoove_document_exports e
  set status = 'failed',
      reconciliation_resolved_at = now(),
      reconciliation_resolved_by = p_resolved_by,
      reconciliation_note = v_note,
      reconciliation_outcome = 'adopted_existing'
  where e.id = v_row.id;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, submission_receipt_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_submission_receipt_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    'success', v_row.file_size_bytes, now()
  )
  returning id into v_new_id;

  return query select 'adopted'::text, v_new_id;
end;
$$;

-- =======================================================================
-- Grants: service_role only, for every function above that is callable
-- =======================================================================
revoke all on function public.claim_submission_receipt_generation(uuid, boolean) from public, anon, authenticated;
revoke all on function public.finalize_submission_receipt(uuid, uuid, text, text, integer, text) from public, anon, authenticated;
revoke all on function public.fail_submission_receipt_generation(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.list_submission_receipts_needing_generation(integer, uuid[]) from public, anon, authenticated;
revoke all on function public.office_get_submission_receipt(uuid, public.branch_enum) from public, anon, authenticated;
revoke all on function public.lohn_get_submission_receipt(uuid, uuid) from public, anon, authenticated;
revoke all on function public.zvoove_export_record_receipt_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
) from public, anon, authenticated;
revoke all on function public.zvoove_resolve_receipt_export_by_evidence(
  uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer
) from public, anon, authenticated;

grant execute on function public.claim_submission_receipt_generation(uuid, boolean) to service_role;
grant execute on function public.finalize_submission_receipt(uuid, uuid, text, text, integer, text) to service_role;
grant execute on function public.fail_submission_receipt_generation(uuid, uuid, text) to service_role;
grant execute on function public.list_submission_receipts_needing_generation(integer, uuid[]) to service_role;
grant execute on function public.office_get_submission_receipt(uuid, public.branch_enum) to service_role;
grant execute on function public.lohn_get_submission_receipt(uuid, uuid) to service_role;
grant execute on function public.zvoove_export_record_receipt_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
) to service_role;
grant execute on function public.zvoove_resolve_receipt_export_by_evidence(
  uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer
) to service_role;
