-- BEL-P3: stored completion document (PDF) per immutable Belehrungen submission.
--
-- Same lifecycle as the Einreichungsnachweis (20261029090000_submission_receipts.sql):
--   pending -> generating -> finalized | failed, lease-fenced claim, bounded automatic attempts with
--   exponential backoff, a manual (Office) retry that ignores the bound but never a live lease.
--
-- Adds, additively and forward-only:
--   1) the private storage bucket `belehrung-completion-documents` (PDF only, no storage policy)
--   2) public.belehrung_completion_documents   one row per belehrung_submissions row
--   3) generation RPCs                         claim / finalize / fail / sweep list / render source
--   4) read RPCs                               office_get_ (branch + confirmed export) and
--                                              lohn_get_ (Lohn work item of the caller's branch)
--
-- The document is internal. It is NOT an applicant document and is never exported to Zvoove.
-- A finalized row is immutable evidence; no row is ever deleted (the submission it belongs to is
-- ON DELETE RESTRICT as well).

set local lock_timeout = '5s';

-- =======================================================================
-- 1) Private bucket
-- =======================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('belehrung-completion-documents', 'belehrung-completion-documents', false, 5242880,
        array['application/pdf'])
on conflict (id) do nothing;

-- =======================================================================
-- 2) belehrung_completion_documents
-- =======================================================================
create table public.belehrung_completion_documents (
  id uuid primary key default gen_random_uuid(),
  -- Exactly one document per submission, ever (also the concurrency guard for creation).
  submission_id uuid not null unique references public.belehrung_submissions (id) on delete restrict,
  applicant_id uuid not null references public.applicants (id) on delete restrict,
  status text not null default 'pending'
    check (status in ('pending', 'generating', 'finalized', 'failed')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  -- Lease fencing: only the holder of the current claim_token can finalize or fail an attempt.
  claim_token uuid,
  lease_expires_at timestamptz,
  last_attempt_at timestamptz,
  -- Closed vocabulary; never free text, never submission content.
  last_error_code text
    check (last_error_code in ('source_unavailable', 'render_failed', 'storage_failed',
                               'finalize_failed', 'unexpected')),
  generator_version text check (generator_version is null or btrim(generator_version) <> ''),
  storage_path text,
  pdf_sha256 text check (pdf_sha256 is null or pdf_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer check (byte_size is null or byte_size > 0),
  generated_at timestamptz,
  created_at timestamptz not null default now(),
  constraint belehrung_completion_documents_finalized_complete check (
    (status = 'finalized')
      = (storage_path is not null and pdf_sha256 is not null and byte_size is not null
         and generator_version is not null and generated_at is not null)),
  constraint belehrung_completion_documents_open_has_no_object check (
    status = 'finalized'
      or (storage_path is null and pdf_sha256 is null and byte_size is null and generated_at is null)),
  constraint belehrung_completion_documents_finalized_no_lease check (
    status <> 'finalized' or (claim_token is null and lease_expires_at is null and last_error_code is null)),
  constraint belehrung_completion_documents_generating_has_lease check (
    status <> 'generating' or (claim_token is not null and lease_expires_at is not null)),
  constraint belehrung_completion_documents_failed_has_code check ((status = 'failed') = (last_error_code is not null))
);
create index idx_belehrung_completion_documents_applicant
  on public.belehrung_completion_documents (applicant_id);
create index idx_belehrung_completion_documents_open
  on public.belehrung_completion_documents (status, last_attempt_at)
  where status <> 'finalized';

-- A finalized document is evidence: never updated, never deleted. A document that is not yet
-- finalized may only change through the RPCs below (no table grant exists); the guard also refuses
-- everything except the lifecycle transitions those RPCs perform.
create function public.guard_belehrung_completion_document_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'finalized'
     and new.id = old.id and new.applicant_id = old.applicant_id and new.submission_id = old.submission_id
     and new.created_at = old.created_at then
    return new;
  end if;

  raise exception 'belehrung completion document is immutable' using errcode = 'P0003';
end;
$$;

revoke all on function public.guard_belehrung_completion_document_immutable() from public, anon, authenticated, service_role;

create trigger guard_belehrung_completion_documents_immutable
  before update or delete on public.belehrung_completion_documents
  for each row execute function public.guard_belehrung_completion_document_immutable();
create trigger guard_belehrung_completion_documents_no_truncate
  before truncate on public.belehrung_completion_documents
  for each statement execute function public.guard_belehrung_completion_document_immutable();

alter table public.belehrung_completion_documents enable row level security;
revoke all on table public.belehrung_completion_documents from public, anon, authenticated, service_role;
-- Metadata only. storage_path and pdf_sha256 are returned by the authorizing RPCs below.
grant select (id, submission_id, applicant_id, status, attempt_count, last_error_code, generator_version,
              byte_size, generated_at, last_attempt_at, created_at)
  on public.belehrung_completion_documents to service_role;

-- =======================================================================
-- 3) Generation RPCs (service_role only)
-- =======================================================================
create function public.claim_belehrung_completion_document(
  p_submission_id uuid,
  p_manual boolean default false
)
returns table (
  outcome text,                 -- claimed | already_finalized | in_progress | backoff | exhausted | no_submission
  document_id uuid,
  claim_token uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub public.belehrung_submissions%rowtype;
  v_doc public.belehrung_completion_documents%rowtype;
  v_token uuid;
begin
  if p_submission_id is null then
    raise exception 'submission is required' using errcode = 'P0004';
  end if;

  select s.* into v_sub from public.belehrung_submissions s where s.id = p_submission_id;
  if not found then
    return query select 'no_submission'::text, null::uuid, null::uuid;
    return;
  end if;

  insert into public.belehrung_completion_documents (submission_id, applicant_id)
  values (v_sub.id, v_sub.applicant_id)
  on conflict on constraint belehrung_completion_documents_submission_id_key do nothing;

  select d.* into v_doc from public.belehrung_completion_documents d where d.submission_id = v_sub.id for update;

  if v_doc.status = 'finalized' then
    return query select 'already_finalized'::text, v_doc.id, null::uuid;
    return;
  end if;

  if v_doc.status = 'generating' and v_doc.lease_expires_at > pg_catalog.now() then
    return query select 'in_progress'::text, v_doc.id, null::uuid;
    return;
  end if;

  if not coalesce(p_manual, false) then
    if v_doc.attempt_count >= 5 then
      return query select 'exhausted'::text, v_doc.id, null::uuid;
      return;
    end if;
    -- An interrupted attempt (expired lease) has already waited out its lease: no further backoff.
    if v_doc.status <> 'generating'
       and v_doc.last_attempt_at is not null
       and v_doc.last_attempt_at > pg_catalog.now()
             - pg_catalog.make_interval(mins => least(power(2, v_doc.attempt_count)::integer, 60)) then
      return query select 'backoff'::text, v_doc.id, null::uuid;
      return;
    end if;
  end if;

  v_token := gen_random_uuid();
  update public.belehrung_completion_documents d
  set status = 'generating',
      claim_token = v_token,
      lease_expires_at = pg_catalog.now() + interval '5 minutes',
      attempt_count = d.attempt_count + 1,
      last_attempt_at = pg_catalog.now(),
      last_error_code = null
  where d.id = v_doc.id;

  return query select 'claimed'::text, v_doc.id, v_token;
end;
$$;

create function public.finalize_belehrung_completion_document(
  p_document_id uuid,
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
  v_doc public.belehrung_completion_documents%rowtype;
begin
  if p_document_id is null or p_claim_token is null or p_storage_path is null or p_pdf_sha256 is null
     or p_byte_size is null or p_generator_version is null then
    raise exception 'all parameters are required' using errcode = 'P0004';
  end if;

  select d.* into v_doc
  from public.belehrung_completion_documents d
  where d.id = p_document_id and d.status = 'generating' and d.claim_token = p_claim_token
  for update;

  if not found then
    raise exception 'document claim not found or already settled' using errcode = 'P0002';
  end if;

  if p_storage_path not like v_doc.applicant_id::text || '/%' or p_storage_path not like '%.pdf' then
    raise exception 'storage path does not belong to the applicant' using errcode = 'P0004';
  end if;

  update public.belehrung_completion_documents d
  set status = 'finalized',
      storage_path = p_storage_path,
      pdf_sha256 = p_pdf_sha256,
      byte_size = p_byte_size,
      generator_version = p_generator_version,
      generated_at = pg_catalog.now(),
      claim_token = null,
      lease_expires_at = null,
      last_error_code = null
  where d.id = v_doc.id;
end;
$$;

create function public.fail_belehrung_completion_document(
  p_document_id uuid,
  p_claim_token uuid,
  p_error_code text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_document_id is null or p_claim_token is null or p_error_code is null then
    raise exception 'all parameters are required' using errcode = 'P0004';
  end if;

  update public.belehrung_completion_documents d
  set status = 'failed', last_error_code = p_error_code, claim_token = null, lease_expires_at = null
  where d.id = p_document_id and d.status = 'generating' and d.claim_token = p_claim_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- Sweep: submissions whose document does not exist yet, or is pending/failed within the automatic
-- bound and past its backoff, or whose lease expired (interrupted attempt). Oldest first.
create function public.list_belehrung_completion_documents_needing_generation(p_limit integer default 20)
returns table (submission_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id
  from public.belehrung_submissions s
  left join public.belehrung_completion_documents d on d.submission_id = s.id
  where d.id is null
     or (d.status in ('pending', 'failed')
         and d.attempt_count < 5
         and (d.last_attempt_at is null
              or d.last_attempt_at <= pg_catalog.now()
                   - pg_catalog.make_interval(mins => least(power(2, d.attempt_count)::integer, 60))))
     or (d.status = 'generating' and d.lease_expires_at <= pg_catalog.now() and d.attempt_count < 5)
  order by s.submitted_at, s.id
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
$$;

-- Everything the renderer prints, read from the immutable submission and its pinned versions.
-- Personalnummer / name are the applicant's current identity (they are not part of the submission).
create function public.get_belehrung_completion_source(p_submission_id uuid)
returns table (
  submission_id uuid,
  applicant_id uuid,
  first_name text,
  last_name text,
  personalnummer text,
  submitted_at timestamptz,
  confirmation_text_version text,
  confirmation_text text,
  stages jsonb
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    s.id, s.applicant_id, p.first_name, p.last_name, l.personalnummer,
    s.submitted_at, s.confirmation_text_version, s.confirmation_text,
    jsonb_build_array(
      jsonb_build_object(
        'stage', 'sicherheit',
        'video_version', (select v.version from public.belehrung_videos v where v.id = s.sicherheit_video_id),
        'question_set_version', (select q.version from public.belehrung_question_sets q where q.id = s.sicherheit_question_set_id),
        'video_ended_at', s.sicherheit_video_ended_at,
        'passed_at', s.sicherheit_passed_at,
        'renewal_due_on', s.sicherheit_renewal_due_on),
      jsonb_build_object(
        'stage', 'folgebelehrung',
        'video_version', (select v.version from public.belehrung_videos v where v.id = s.folgebelehrung_video_id),
        'question_set_version', (select q.version from public.belehrung_question_sets q where q.id = s.folgebelehrung_question_set_id),
        'video_ended_at', s.folgebelehrung_video_ended_at,
        'passed_at', s.folgebelehrung_passed_at,
        'renewal_due_on', s.folgebelehrung_renewal_due_on))
  from public.belehrung_submissions s
  left join public.applicant_profiles p on p.applicant_id = s.applicant_id
  left join public.zvoove_links l on l.applicant_id = s.applicant_id
  where s.id = p_submission_id
$$;

-- =======================================================================
-- 4) Read RPCs
-- =======================================================================
-- State of the document of the applicant's latest submission, as the UI shows it:
--   not_available  the applicant has no submission yet
--   pending / generating / failed / finalized
create function public.internal_belehrung_completion_view(p_applicant_id uuid)
returns table (
  state text,
  document_id uuid,
  submission_id uuid,
  submitted_at timestamptz,
  generator_version text,
  generated_at timestamptz,
  byte_size integer,
  pdf_sha256 text,
  storage_path text,
  attempt_count integer,
  last_error_code text,
  lease_expired boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    case when d.id is null then 'pending' else d.status end,
    d.id,
    s.id,
    s.submitted_at,
    d.generator_version,
    d.generated_at,
    d.byte_size,
    d.pdf_sha256,
    d.storage_path,
    coalesce(d.attempt_count, 0),
    d.last_error_code,
    coalesce(d.status = 'generating' and d.lease_expires_at <= pg_catalog.now(), false)
  from public.belehrung_submissions s
  left join public.belehrung_completion_documents d on d.submission_id = s.id
  where s.applicant_id = p_applicant_id
  order by s.submitted_at desc, s.id desc
  limit 1
$$;

revoke all on function public.internal_belehrung_completion_view(uuid) from public, anon, authenticated, service_role;

create function public.office_get_belehrung_completion_document(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  state text,
  document_id uuid,
  submission_id uuid,
  submitted_at timestamptz,
  generator_version text,
  generated_at timestamptz,
  byte_size integer,
  pdf_sha256 text,
  storage_path text,
  attempt_count integer,
  last_error_code text,
  lease_expired boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  if p_office_branch is null or p_applicant_id is null then
    raise exception 'office branch and applicant id are required' using errcode = 'P0004';
  end if;

  -- Same scope as the Belehrungen employee page: branch + confirmed Zvoove export.
  if not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) e
    where e.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  return query
  select * from public.internal_belehrung_completion_view(p_applicant_id);

  if not found then
    return query select 'not_available'::text, null::uuid, null::uuid, null::timestamptz, null::text,
      null::timestamptz, null::integer, null::text, null::text, 0, null::text, false;
  end if;
end;
$$;

-- Lohn sees it like every other Lohn document: the applicant must be a Lohn work item of the
-- caller's branch. Anything else is P0002, indistinguishable from "does not exist".
create function public.lohn_get_belehrung_completion_document(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  state text,
  document_id uuid,
  submission_id uuid,
  submitted_at timestamptz,
  generator_version text,
  generated_at timestamptz,
  byte_size integer,
  pdf_sha256 text,
  storage_path text,
  attempt_count integer,
  last_error_code text,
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

  return query
  select * from public.internal_belehrung_completion_view(p_applicant_id);

  if not found then
    return query select 'not_available'::text, null::uuid, null::uuid, null::timestamptz, null::text,
      null::timestamptz, null::integer, null::text, null::text, 0, null::text, false;
  end if;
end;
$$;

-- =======================================================================
-- 5) Privileges: service_role only
-- =======================================================================
do $$
declare
  f text;
begin
  foreach f in array array[
    'claim_belehrung_completion_document(uuid, boolean)',
    'finalize_belehrung_completion_document(uuid, uuid, text, text, integer, text)',
    'fail_belehrung_completion_document(uuid, uuid, text)',
    'list_belehrung_completion_documents_needing_generation(integer)',
    'get_belehrung_completion_source(uuid)',
    'office_get_belehrung_completion_document(uuid, public.branch_enum)',
    'lohn_get_belehrung_completion_document(uuid, uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
