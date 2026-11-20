-- BEL-CX: durable export ledger for the finalized Belehrungsnachweis PDF -> zvoove candidate PE Kontakt.
--
-- One row per finalized completion document (UNIQUE document_id): a duplicate trigger, a second worker or a
-- repeated enqueue can never create a second row, and every state change goes through a SECURITY DEFINER
-- function that checks the current status and the claim token. zvoove has no DELETE and no idempotency key,
-- so a duplicate upload is irreversible; the service additionally reads the candidate's files first and
-- adopts a byte-identical copy.
--
-- State machine
--   pending ──claim──> in_flight ──finalize──> exported
--      ^                  ├─ settle('pending')  nothing sent, attempt not consumed (defer)
--      │                  ├─ settle('failed') ──> failed ──claim (attempts < max, backoff elapsed)──> in_flight
--      │                  ├─ settle('blocked_employee')  terminal: the person is already an employee
--      │                  ├─ settle('blocked_identity')  needs a person (or a manual Office retry)
--      │                  └─ settle('reconciliation_required') ──reconcile claim──> in_flight (READ ONLY)
--   in_flight, stale: upload never started -> pending; upload started -> reconciliation_required.
--   Office retry: failed | blocked_identity -> pending (attempts reset). Never from exported,
--   reconciliation_required or blocked_employee.
-- 'failed' means the write certainly did not happen; anything uncertain is reconciliation_required and is
-- never re-sent automatically.
--
-- No personal data, no Personalnummer, no storage path and no raw zvoove response is stored here: closed
-- vocabularies and zvoove technical ids only.
--
-- Security: RLS on, no policy, every default privilege revoked; service_role may SELECT only. Office reads
-- and retries go through branch-checked functions (same scope as the Belehrungen employee page).

create table public.belehrung_completion_exports (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null unique
    references public.belehrung_completion_documents (id) on delete restrict,
  submission_id uuid not null references public.belehrung_submissions (id) on delete restrict,
  applicant_id uuid not null references public.applicants (id) on delete restrict,
  pdf_sha256 text not null check (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer not null check (byte_size > 0),
  status text not null default 'pending'
    check (status in ('pending', 'in_flight', 'exported', 'blocked_employee', 'blocked_identity',
                      'failed', 'reconciliation_required')),
  block_reason text
    check (block_reason is null or block_reason in (
      'employee_converted', 'identity_mismatch', 'identity_unverified', 'identity_name_match_unconfirmed',
      'identity_unresolvable', 'identity_not_recorded', 'identity_transition_evidence_required',
      'identity_no_link', 'identity_check_failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  last_attempt_at timestamptz,
  last_error_code text check (last_error_code is null or length(last_error_code) between 1 and 60),
  claim_token uuid,
  claimed_at timestamptz,
  -- Set immediately before the zvoove write; its absence on a stale claim proves nothing was sent.
  upload_started_at timestamptz,
  zvoove_kontakt_id integer,
  zvoove_contact_id integer,
  zvoove_contact_db_id integer,
  exported_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint belehrung_completion_exports_exported_consistency check (
    (status = 'exported') = (zvoove_contact_id is not null and zvoove_contact_db_id is not null and exported_at is not null)
  ),
  constraint belehrung_completion_exports_in_flight_consistency check (
    (status = 'in_flight') = (claim_token is not null and claimed_at is not null)
  ),
  constraint belehrung_completion_exports_block_reason_consistency check (
    (status in ('blocked_employee', 'blocked_identity')) = (block_reason is not null)
  )
);

create index idx_belehrung_completion_exports_status on public.belehrung_completion_exports (status, next_attempt_at);
create index idx_belehrung_completion_exports_applicant on public.belehrung_completion_exports (applicant_id);

create trigger set_belehrung_completion_exports_updated_at
  before update on public.belehrung_completion_exports
  for each row execute function set_updated_at();

alter table public.belehrung_completion_exports enable row level security;
revoke all on table public.belehrung_completion_exports from public;
revoke all on table public.belehrung_completion_exports from anon;
revoke all on table public.belehrung_completion_exports from authenticated;
revoke all on table public.belehrung_completion_exports from service_role;
grant select on public.belehrung_completion_exports to service_role;

-- ---------------------------------------------------------------------
-- enqueue: one row for a FINALIZED document; idempotent. Returns the row id (new or existing), or null when
-- the document does not exist or is not finalized.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_cexp_enqueue(p_document_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_document_id is null then
    raise exception 'document id required' using errcode = 'P0004';
  end if;
  insert into public.belehrung_completion_exports (document_id, submission_id, applicant_id, pdf_sha256, byte_size)
  select d.id, d.submission_id, d.applicant_id, d.pdf_sha256, d.byte_size
    from public.belehrung_completion_documents d
   where d.id = p_document_id and d.status = 'finalized'
  on conflict (document_id) do nothing
  returning id into v_id;
  if v_id is null then
    select e.id into v_id from public.belehrung_completion_exports e where e.document_id = p_document_id;
  end if;
  return v_id;
end;
$$;

-- Safety net for a restart between finalization and enqueue: finalized documents generated since p_since that
-- have no row yet. Older documents are never enqueued implicitly (an explicit, dated backfill is a decision).
create function public.internal_belehrung_cexp_enqueue_since(p_since timestamptz)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_since is null then
    raise exception 'since required' using errcode = 'P0004';
  end if;
  with ins as (
    insert into public.belehrung_completion_exports (document_id, submission_id, applicant_id, pdf_sha256, byte_size)
    select d.id, d.submission_id, d.applicant_id, d.pdf_sha256, d.byte_size
      from public.belehrung_completion_documents d
     where d.status = 'finalized' and d.generated_at >= p_since
    on conflict (document_id) do nothing
    returning 1
  )
  select count(*) into v_count from ins;
  return v_count;
end;
$$;

-- Due work: pending, failed within the attempt bound and past backoff, and reconciliation rows past backoff
-- (those are only ever READ).
create function public.internal_belehrung_cexp_list_due(p_limit integer, p_max_attempts integer, p_max_reconcile_attempts integer)
returns table (export_id uuid, document_id uuid, mode text)
language sql
stable
security definer
set search_path = ''
as $$
  select e.id, e.document_id,
         case when e.status = 'reconciliation_required' then 'reconcile' else 'upload' end
    from public.belehrung_completion_exports e
   where e.next_attempt_at <= now()
     and (e.status = 'pending'
          or (e.status = 'failed' and e.attempts < p_max_attempts)
          or (e.status = 'reconciliation_required' and e.attempts < p_max_reconcile_attempts))
   order by e.created_at, e.id
   limit greatest(p_limit, 0)
$$;

-- ---------------------------------------------------------------------
-- claim: atomic, consumes an attempt. p_mode 'upload' claims pending|failed, 'reconcile' claims
-- reconciliation_required. Returns the token, or no row when the row is not claimable now.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_cexp_claim(
  p_export_id uuid,
  p_mode text,
  p_max_attempts integer
)
returns table (claim_token uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token uuid := gen_random_uuid();
begin
  if p_mode is null or p_mode not in ('upload', 'reconcile') or p_max_attempts is null or p_max_attempts < 1 then
    raise exception 'invalid completion export claim input' using errcode = 'P0004';
  end if;
  return query
  update public.belehrung_completion_exports e
     set status = 'in_flight',
         claim_token = v_token,
         claimed_at = now(),
         last_attempt_at = now(),
         attempts = e.attempts + 1,
         upload_started_at = case when p_mode = 'upload' then null else e.upload_started_at end
   where e.id = p_export_id
     and e.next_attempt_at <= now()
     and (
       (p_mode = 'upload' and (e.status = 'pending' or (e.status = 'failed' and e.attempts < p_max_attempts)))
       or (p_mode = 'reconcile' and e.status = 'reconciliation_required' and e.attempts < p_max_attempts)
     )
  returning v_token;
end;
$$;

-- Marks that the zvoove write is about to start. Only the claim holder, only once per claim.
create function public.internal_belehrung_cexp_mark_upload_started(p_export_id uuid, p_claim_token uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.belehrung_completion_exports e
     set upload_started_at = now()
   where e.id = p_export_id and e.status = 'in_flight' and e.claim_token = p_claim_token
     and e.upload_started_at is null;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'completion export is not in flight under this claim' using errcode = 'P0003';
  end if;
end;
$$;

-- finalize: in_flight (matching token) -> exported.
create function public.internal_belehrung_cexp_finalize(
  p_export_id uuid,
  p_claim_token uuid,
  p_contact_id integer,
  p_contact_db_id integer,
  p_kontakt_id integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_claim_token is null or p_contact_id is null or p_contact_db_id is null then
    raise exception 'zvoove file identity required' using errcode = 'P0004';
  end if;
  update public.belehrung_completion_exports e
     set status = 'exported',
         zvoove_contact_id = p_contact_id,
         zvoove_contact_db_id = p_contact_db_id,
         zvoove_kontakt_id = p_kontakt_id,
         exported_at = now(),
         claim_token = null,
         claimed_at = null,
         last_error_code = null,
         block_reason = null
   where e.id = p_export_id and e.status = 'in_flight' and e.claim_token = p_claim_token;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'completion export is not in flight under this claim' using errcode = 'P0003';
  end if;
end;
$$;

-- fail / defer / block: in_flight (matching token) -> failed | blocked_* | reconciliation_required | pending.
-- 'pending' (defer) gives the consumed attempt back: nothing was sent and nothing was decided.
-- A 'failed' or 'reconciliation_required' row waits p_retry_minutes before it is due again.
create function public.internal_belehrung_cexp_settle(
  p_export_id uuid,
  p_claim_token uuid,
  p_status text,
  p_error_code text,
  p_block_reason text,
  p_retry_minutes integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_status is null
     or p_status not in ('pending', 'failed', 'blocked_employee', 'blocked_identity', 'reconciliation_required')
     or p_error_code is null or length(btrim(p_error_code)) = 0
     or p_retry_minutes is null or p_retry_minutes < 0
     or ((p_status in ('blocked_employee', 'blocked_identity')) <> (p_block_reason is not null)) then
    raise exception 'invalid completion export settle input' using errcode = 'P0004';
  end if;
  if p_status = 'blocked_employee' and p_block_reason is distinct from 'employee_converted' then
    raise exception 'invalid completion export settle input' using errcode = 'P0004';
  end if;
  update public.belehrung_completion_exports e
     set status = p_status,
         last_error_code = p_error_code,
         block_reason = p_block_reason,
         attempts = case when p_status = 'pending' then greatest(e.attempts - 1, 0) else e.attempts end,
         next_attempt_at = now() + make_interval(mins => p_retry_minutes),
         claim_token = null,
         claimed_at = null
   where e.id = p_export_id and e.status = 'in_flight' and e.claim_token = p_claim_token;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'completion export is not in flight under this claim' using errcode = 'P0003';
  end if;
end;
$$;

-- Stale claims: the worker died. Upload never started -> nothing was sent -> pending again. Upload started ->
-- possibly sent -> reconciliation_required, never re-sent.
create function public.internal_belehrung_cexp_sweep_stale(p_stale_minutes integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_stale_minutes is null or p_stale_minutes < 1 then
    raise exception 'invalid stale window' using errcode = 'P0004';
  end if;
  update public.belehrung_completion_exports e
     set status = case when e.upload_started_at is null then 'pending' else 'reconciliation_required' end,
         last_error_code = 'stale_claim',
         next_attempt_at = now(),
         claim_token = null,
         claimed_at = null
   where e.status = 'in_flight' and e.claimed_at < now() - make_interval(mins => p_stale_minutes);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'internal_belehrung_cexp_enqueue(uuid)',
    'internal_belehrung_cexp_enqueue_since(timestamptz)',
    'internal_belehrung_cexp_list_due(integer, integer, integer)',
    'internal_belehrung_cexp_claim(uuid, text, integer)',
    'internal_belehrung_cexp_mark_upload_started(uuid, uuid)',
    'internal_belehrung_cexp_finalize(uuid, uuid, integer, integer, integer)',
    'internal_belehrung_cexp_settle(uuid, uuid, text, text, text, integer)',
    'internal_belehrung_cexp_sweep_stale(integer)'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('revoke all on function public.%s from anon', f);
    execute format('revoke all on function public.%s from authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- Office: branch-checked status read and retry (service_role only, like every office_* function here).
-- No Personalnummer, storage path or raw error text is returned.
-- ---------------------------------------------------------------------
create function public.office_get_belehrung_completion_export(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  status text,
  block_reason text,
  last_error_code text,
  attempts integer,
  last_attempt_at timestamptz,
  exported_at timestamptz,
  can_retry boolean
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
  if not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) c where c.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;
  return query
  select e.status, e.block_reason, e.last_error_code, e.attempts, e.last_attempt_at, e.exported_at,
         e.status in ('failed', 'blocked_identity')
    from public.belehrung_completion_exports e
   where e.applicant_id = p_applicant_id
   order by e.created_at desc, e.id desc
   limit 1;
end;
$$;

-- Manual retry: failed | blocked_identity -> pending (attempts reset), nothing else. The worker still runs the
-- full identity verification and the remote duplicate check on the next claim.
create function public.office_retry_belehrung_completion_export(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_office_branch is null or p_applicant_id is null then
    raise exception 'office branch and applicant id are required' using errcode = 'P0004';
  end if;
  if not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) c where c.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;
  update public.belehrung_completion_exports e
     set status = 'pending', block_reason = null, attempts = 0, next_attempt_at = now(),
         last_error_code = null
   where e.id = (
           select x.id from public.belehrung_completion_exports x
            where x.applicant_id = p_applicant_id order by x.created_at desc, x.id desc limit 1)
     and e.status in ('failed', 'blocked_identity');
  get diagnostics v_updated = row_count;
  return case when v_updated = 1 then 'requeued' else 'not_retryable' end;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'office_get_belehrung_completion_export(uuid, public.branch_enum)',
    'office_retry_belehrung_completion_export(uuid, public.branch_enum)'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('revoke all on function public.%s from anon', f);
    execute format('revoke all on function public.%s from authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
