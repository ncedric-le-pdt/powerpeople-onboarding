-- BEL-P3 identity hardening: every finalized completion PDF records the exact Personalnummer (and which
-- zvoove convention it came from) that was printed into it.
--
-- Why: the PDF names a person by Personalnummer, read from zvoove_links at render time. A completion document
-- is immutable evidence, but the link can change later (a candidate-id Personalnummer becomes a payroll number,
-- a link is corrected). Anything that later attaches the PDF to a zvoove record must be able to prove that the
-- identity it resolved is the identity the PDF states. Without a recorded identity that proof is impossible.
--
-- Additive and forward-only on top of 20261119100000_belehrung_completion_documents.sql:
--   1) columns rendered_personalnummer / rendered_personalnummer_source / identity_basis
--   2) finalize is VERSIONED: the six-argument function now fails closed (it can no longer finalize anything),
--      finalize_..._v2 requires and records the identity
--   3) the immutability guard additionally refuses to finalize a row whose identity is not recorded, and an
--      insert guard refuses any row that is not a fresh pending one (no finalized legacy row can be created)
--   4) get_belehrung_completion_source also returns the Personalnummer source
--   5) a document that cannot be rendered because the applicant has no Personalnummer fails with the closed
--      code identity_unavailable; the sweep retries it only once a zvoove link exists (no retry loop)
--   6) service-role-only export interface: reference, authoritative identity check, storage reference
--
-- Nothing already finalized is touched. A row finalized before this migration keeps identity_basis
-- 'legacy_unrecorded' for good (the immutability trigger forbids any update of a finalized row): it keeps
-- working for Office and Lohn, and is simply not exportable until a separately designed, evidence-backed
-- process exists. No bytes, SHA-256, size, generator version or storage path is ever modified.

set local lock_timeout = '5s';

-- =======================================================================
-- 1) Identity columns
-- =======================================================================
-- ADD COLUMN with a constant default is a catalog-only change: it fires no row trigger and rewrites nothing.
-- Every row that exists right now therefore starts as 'legacy_unrecorded'.
alter table public.belehrung_completion_documents
  add column rendered_personalnummer text,
  add column rendered_personalnummer_source text,
  add column identity_basis text not null default 'legacy_unrecorded';

-- From now on a new row starts as 'open' (no identity yet) and only finalize_..._v2 can change that.
alter table public.belehrung_completion_documents alter column identity_basis set default 'open';

-- Rows that are not finalized yet carry no document and no identity: 'open'. (Updating a non-finalized row is
-- allowed by the guard. Finalized rows are never touched.)
update public.belehrung_completion_documents set identity_basis = 'open' where status <> 'finalized';

alter table public.belehrung_completion_documents
  add constraint belehrung_completion_documents_identity_basis_check
    check (identity_basis in ('open', 'recorded', 'legacy_unrecorded')),
  -- A finalized row is either recorded (new) or legacy (finalized before this migration); an unfinalized row is open.
  add constraint belehrung_completion_documents_identity_matches_status
    check ((status = 'finalized') = (identity_basis in ('recorded', 'legacy_unrecorded'))),
  -- recorded <=> both values present; they are stored exactly as printed (trimmed, non-empty).
  add constraint belehrung_completion_documents_identity_recorded_complete
    check ((identity_basis = 'recorded') = (rendered_personalnummer is not null and rendered_personalnummer_source is not null)),
  add constraint belehrung_completion_documents_identity_value_shape
    check (rendered_personalnummer is null
           or (length(rendered_personalnummer) > 0 and rendered_personalnummer = btrim(rendered_personalnummer))),
  add constraint belehrung_completion_documents_identity_source_values
    check (rendered_personalnummer_source is null
           or rendered_personalnummer_source in ('external_payroll_employee_number', 'candidate_id'));

-- The Personalnummer itself is never granted: it is read only by the authorizing RPCs below.
grant select (identity_basis, rendered_personalnummer_source) on public.belehrung_completion_documents to service_role;

-- =======================================================================
-- 2) Error vocabulary
-- =======================================================================
alter table public.belehrung_completion_documents drop constraint belehrung_completion_documents_last_error_code_check;
alter table public.belehrung_completion_documents
  add constraint belehrung_completion_documents_last_error_code_check
    check (last_error_code in ('source_unavailable', 'render_failed', 'storage_failed',
                               'finalize_failed', 'identity_unavailable', 'unexpected'));

-- =======================================================================
-- 3) Guards
-- =======================================================================
create or replace function public.guard_belehrung_completion_document_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'finalized'
     and new.id = old.id and new.applicant_id = old.applicant_id and new.submission_id = old.submission_id
     and new.created_at = old.created_at then
    -- A document can only become finalized together with its recorded identity.
    if new.status = 'finalized' and new.identity_basis <> 'recorded' then
      raise exception 'a completion document can only be finalized with its identity recorded' using errcode = 'P0005';
    end if;
    return new;
  end if;

  raise exception 'belehrung completion document is immutable' using errcode = 'P0003';
end;
$$;

revoke all on function public.guard_belehrung_completion_document_immutable() from public, anon, authenticated, service_role;

-- No row can be created already finalized or already carrying an identity: creation is the claim's insert of a
-- fresh pending row, nothing else. (Fixtures that must simulate old rows disable triggers explicitly.)
create function public.guard_belehrung_completion_document_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status <> 'pending' or new.identity_basis <> 'open'
     or new.rendered_personalnummer is not null or new.rendered_personalnummer_source is not null then
    raise exception 'a completion document is created pending, without identity' using errcode = 'P0005';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_belehrung_completion_document_insert() from public, anon, authenticated, service_role;

create trigger guard_belehrung_completion_documents_insert
  before insert on public.belehrung_completion_documents
  for each row execute function public.guard_belehrung_completion_document_insert();

-- =======================================================================
-- 4) Versioned finalize: the old signature fails closed, v2 records the identity
-- =======================================================================
-- Same signature as before, so an application build that still calls it gets a clear, closed failure
-- (recorded as finalize_failed, object removed, retried later) instead of silently producing a document without
-- identity. It cannot finalize anything.
create or replace function public.finalize_belehrung_completion_document(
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
begin
  raise exception 'finalize_belehrung_completion_document no longer finalizes: use finalize_belehrung_completion_document_v2, which records the rendered identity'
    using errcode = 'P0005';
end;
$$;

create function public.finalize_belehrung_completion_document_v2(
  p_document_id uuid,
  p_claim_token uuid,
  p_storage_path text,
  p_pdf_sha256 text,
  p_byte_size integer,
  p_generator_version text,
  p_rendered_personalnummer text,
  p_rendered_personalnummer_source text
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
     or p_byte_size is null or p_generator_version is null
     or p_rendered_personalnummer is null or p_rendered_personalnummer_source is null then
    raise exception 'all parameters are required' using errcode = 'P0004';
  end if;

  -- Stored exactly as printed: the renderer prints the trimmed value, so only a trimmed, non-empty one is accepted.
  if length(p_rendered_personalnummer) = 0 or p_rendered_personalnummer <> btrim(p_rendered_personalnummer) then
    raise exception 'the rendered personalnummer must be non-empty and trimmed' using errcode = 'P0004';
  end if;
  if p_rendered_personalnummer_source not in ('external_payroll_employee_number', 'candidate_id') then
    raise exception 'unknown personalnummer source' using errcode = 'P0004';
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
      rendered_personalnummer = p_rendered_personalnummer,
      rendered_personalnummer_source = p_rendered_personalnummer_source,
      identity_basis = 'recorded',
      claim_token = null,
      lease_expires_at = null,
      last_error_code = null
  where d.id = v_doc.id;
end;
$$;

-- =======================================================================
-- 5) Render source: also the Personalnummer source (same row, same snapshot)
-- =======================================================================
drop function public.get_belehrung_completion_source(uuid);

create function public.get_belehrung_completion_source(p_submission_id uuid)
returns table (
  submission_id uuid,
  applicant_id uuid,
  first_name text,
  last_name text,
  personalnummer text,
  personalnummer_source text,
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
    s.id, s.applicant_id, p.first_name, p.last_name, btrim(l.personalnummer), l.personalnummer_source,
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
-- 6) Sweep: identity_unavailable is retried only once a zvoove link exists
-- =======================================================================
-- A document that failed with identity_unavailable has nothing to retry until the applicant has a zvoove link
-- (and therefore a Personalnummer). The sweep leaves it alone until then, so a missing mapping never produces a
-- retry loop; once the link exists the normal bounded backoff applies. The Office retry is unaffected.
create or replace function public.list_belehrung_completion_documents_needing_generation(p_limit integer default 20)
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
         and (d.last_error_code is distinct from 'identity_unavailable'
              or exists (select 1 from public.zvoove_links l where l.applicant_id = d.applicant_id))
         and (d.last_attempt_at is null
              or d.last_attempt_at <= pg_catalog.now()
                   - pg_catalog.make_interval(mins => least(power(2, d.attempt_count)::integer, 60))))
     or (d.status = 'generating' and d.lease_expires_at <= pg_catalog.now() and d.attempt_count < 5)
  order by s.submitted_at, s.id
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
$$;

-- =======================================================================
-- 7) Export interface (service_role only, no names, no Personalnummer values)
-- =======================================================================
-- What a later exporter may read about a document, without the storage path and without any personal data.
-- identity_state compares the RECORDED identity with the applicant's CURRENT link (advisory, for selection):
--   not_finalized | not_recorded (finalized before this amendment) | no_link | match
--   | transition_evidence_required (recorded as candidate_id, link now a payroll number: possibly legitimate,
--     never permission by itself) | mismatch
create function public.get_belehrung_completion_export_ref(p_document_id uuid)
returns table (
  document_id uuid,
  submission_id uuid,
  applicant_id uuid,
  status text,
  submitted_at timestamptz,
  generated_at timestamptz,
  pdf_sha256 text,
  byte_size integer,
  generator_version text,
  identity_basis text,
  rendered_personalnummer_source text,
  identity_state text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    d.id, d.submission_id, d.applicant_id, d.status, s.submitted_at, d.generated_at,
    d.pdf_sha256, d.byte_size, d.generator_version, d.identity_basis, d.rendered_personalnummer_source,
    case
      when d.status <> 'finalized' then 'not_finalized'
      when d.identity_basis <> 'recorded' then 'not_recorded'
      when l.applicant_id is null then 'no_link'
      when btrim(l.personalnummer) = d.rendered_personalnummer
           and l.personalnummer_source = d.rendered_personalnummer_source then 'match'
      when d.rendered_personalnummer_source = 'candidate_id'
           and l.personalnummer_source = 'external_payroll_employee_number' then 'transition_evidence_required'
      else 'mismatch'
    end
  from public.belehrung_completion_documents d
  join public.belehrung_submissions s on s.id = d.submission_id
  left join public.zvoove_links l on l.applicant_id = d.applicant_id
  where d.id = p_document_id
$$;

-- The authoritative check, run immediately before a send. The caller passes the identity its own resolver
-- verified (the Personalnummer and source that selected the target zvoove record). The answer is a closed word;
-- the recorded value is never returned. 'match' requires three-way equality: what the PDF states, what the
-- caller verified, and the applicant's current link. A different convention is never inferred from equal digits.
--   not_found | not_finalized | not_recorded | no_link | match | transition_evidence_required | mismatch
create function public.check_belehrung_completion_identity(
  p_document_id uuid,
  p_verified_personalnummer text,
  p_verified_source text
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_doc public.belehrung_completion_documents%rowtype;
  v_link_number text;
  v_link_source text;
  v_verified text;
begin
  select d.* into v_doc from public.belehrung_completion_documents d where d.id = p_document_id;
  if not found then return 'not_found'; end if;
  if v_doc.status <> 'finalized' then return 'not_finalized'; end if;
  if v_doc.identity_basis <> 'recorded' then return 'not_recorded'; end if;

  select btrim(l.personalnummer), l.personalnummer_source into v_link_number, v_link_source
  from public.zvoove_links l where l.applicant_id = v_doc.applicant_id;
  if not found then return 'no_link'; end if;

  v_verified := btrim(p_verified_personalnummer);
  if v_verified is null or v_verified = '' or p_verified_source is null
     or p_verified_source not in ('external_payroll_employee_number', 'candidate_id') then
    return 'mismatch';
  end if;

  if v_verified = v_doc.rendered_personalnummer
     and p_verified_source = v_doc.rendered_personalnummer_source
     and v_link_number = v_verified
     and v_link_source = p_verified_source then
    return 'match';
  end if;

  if v_doc.rendered_personalnummer_source = 'candidate_id'
     and p_verified_source = 'external_payroll_employee_number'
     and v_link_source = 'external_payroll_employee_number'
     and v_link_number = v_verified then
    return 'transition_evidence_required';
  end if;

  return 'mismatch';
end;
$$;

-- Where the bytes are. Used only inside the completion module, which verifies size and SHA-256 before it
-- hands bytes to anyone. Finalized documents only.
create function public.get_belehrung_completion_storage_ref(p_document_id uuid)
returns table (storage_path text, pdf_sha256 text, byte_size integer)
language sql
stable
security definer
set search_path = ''
as $$
  select d.storage_path, d.pdf_sha256, d.byte_size
  from public.belehrung_completion_documents d
  where d.id = p_document_id and d.status = 'finalized'
$$;

-- =======================================================================
-- 8) Privileges: service_role only
-- =======================================================================
do $$
declare
  f text;
begin
  foreach f in array array[
    'finalize_belehrung_completion_document(uuid, uuid, text, text, integer, text)',
    'finalize_belehrung_completion_document_v2(uuid, uuid, text, text, integer, text, text, text)',
    'get_belehrung_completion_source(uuid)',
    'list_belehrung_completion_documents_needing_generation(integer)',
    'get_belehrung_completion_export_ref(uuid)',
    'check_belehrung_completion_identity(uuid, text, text)',
    'get_belehrung_completion_storage_ref(uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- Operator information only (no row is changed): how many documents were finalized before identity recording.
do $$
declare
  v_legacy integer;
begin
  select count(*) into v_legacy from public.belehrung_completion_documents where identity_basis = 'legacy_unrecorded';
  raise notice 'belehrung completion documents finalized without recorded identity (legacy_unrecorded): %', v_legacy;
end $$;
