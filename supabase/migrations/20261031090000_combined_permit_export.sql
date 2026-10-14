-- Combined front + back export of permit documents.
--
-- Aufenthaltstitel and Arbeitserlaubnis consist of two files (Vorseite,
-- Rückseite). They now leave for Zvoove as ONE combined PDF — one upload
-- per complete pair. The export evidence model keeps its shape (one
-- applicant_zvoove_document_exports row per upload); what this migration
-- adds is the link from that row to the TWO source documents behind it.
--
--   * The combined export row is anchored on the FRONT document
--     (applicant_document_id = the Vorseite). Its sha256_checksum is not
--     the hash of one file but a key derived from both source hashes, so
--     the existing settled-identity unique index
--     (document, checksum, target, route) still guarantees exactly one
--     settled export per pair and content version, and replacing either
--     side produces a different key.
--   * applicant_zvoove_document_export_sources records, per combined
--     export identity, both source documents with side and content hash
--     (and the hash of the combined PDF itself, for audit).
--   * zvoove_export_record_document_result gains one optional trailing
--     parameter, p_source_documents; existing callers are unaffected and
--     single-document exports are recorded exactly as before.
--   * office_get_document_export_states reports a combined export for BOTH
--     of its source documents, and ignores a combined export once one of
--     its sources has been superseded (a replaced side is not exported yet).
--
-- Additive and forward-only: no existing row is changed or rewritten, and
-- no existing export history is touched.

-- ---------------------------------------------------------------------
-- 1) Source documents of a combined export
-- ---------------------------------------------------------------------
create table public.applicant_zvoove_document_export_sources (
  -- identity of the combined export (same columns as the settled-identity index)
  anchor_document_id uuid not null
    references public.applicant_documents (id) on delete restrict,
  combined_checksum text not null
    check (combined_checksum ~ '^[0-9a-f]{64}$'),
  resolved_resource_type text not null
    check (resolved_resource_type in ('candidate', 'employee')),
  resolved_resource_id text not null,
  document_route text not null
    check (length(btrim(document_route)) > 0),
  -- one source document of the pair
  source_document_id uuid not null
    references public.applicant_documents (id) on delete restrict,
  side text not null
    check (side in ('front', 'back')),
  source_sha256 text not null
    check (source_sha256 ~ '^[0-9a-f]{64}$'),
  combined_content_sha256 text
    check (combined_content_sha256 is null or combined_content_sha256 ~ '^[0-9a-f]{64}$'),
  first_export_id uuid not null
    references public.applicant_zvoove_document_exports (id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (
    anchor_document_id, combined_checksum, resolved_resource_type, resolved_resource_id, document_route,
    source_document_id
  )
);

create index idx_applicant_zvoove_document_export_sources_source
  on public.applicant_zvoove_document_export_sources (source_document_id);

alter table public.applicant_zvoove_document_export_sources enable row level security;

-- Same posture as the export table itself: no write grant to anything;
-- rows are written only by zvoove_export_record_document_result.
grant select on public.applicant_zvoove_document_export_sources to service_role;

-- ---------------------------------------------------------------------
-- 2) zvoove_export_record_document_result — + p_source_documents
-- ---------------------------------------------------------------------
drop function if exists public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
);

create function public.zvoove_export_record_document_result(
  p_claim_token uuid,
  p_applicant_id uuid,
  p_applicant_document_id uuid,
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
  p_file_size_bytes integer default null,
  -- Combined front + back export only: [{document_id, side, sha256,
  -- combined_content_sha256}, ...] — exactly one front (which must be
  -- p_applicant_document_id) and one back.
  p_source_documents jsonb default null
)
returns table (
  id uuid,
  status text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt_id uuid;
  v_new_id uuid;
  v_new_status text;
  v_new_created_at timestamptz;
  v_source jsonb;
  v_front_count integer := 0;
  v_back_count integer := 0;
  v_type text;
  v_requirement uuid;
  v_source_type text;
  v_source_requirement uuid;
  v_source_id uuid;
begin
  if p_claim_token is null or p_applicant_id is null or p_applicant_document_id is null then
    raise exception 'p_claim_token, p_applicant_id and p_applicant_document_id are required'
      using errcode = 'P0004';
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
    raise exception 'export claim not found, already finalized, or does not match applicant'
      using errcode = 'P0002';
  end if;

  select d.document_type, d.requirement_id into v_type, v_requirement
  from public.applicant_documents d
  where d.id = p_applicant_document_id and d.applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for applicant' using errcode = 'P0002';
  end if;

  -- A combined export names exactly its two sources, validated before
  -- anything is written.
  if p_source_documents is not null then
    if jsonb_typeof(p_source_documents) <> 'array' or jsonb_array_length(p_source_documents) <> 2 then
      raise exception 'p_source_documents must list exactly two documents' using errcode = 'P0004';
    end if;
    if v_type not in ('residence_permit', 'work_permit') then
      raise exception 'only permit documents are exported as front + back' using errcode = 'P0004';
    end if;

    for v_source in select * from jsonb_array_elements(p_source_documents) loop
      if (v_source ->> 'side') = 'front' then
        v_front_count := v_front_count + 1;
        if (v_source ->> 'document_id')::uuid is distinct from p_applicant_document_id then
          raise exception 'the front source must be the anchor document' using errcode = 'P0004';
        end if;
      elsif (v_source ->> 'side') = 'back' then
        v_back_count := v_back_count + 1;
      else
        raise exception 'invalid source side' using errcode = 'P0004';
      end if;

      if coalesce(v_source ->> 'sha256', '') !~ '^[0-9a-f]{64}$' then
        raise exception 'source sha256 must be a 64-character lowercase hex digest' using errcode = 'P0004';
      end if;
      if (v_source ->> 'combined_content_sha256') is not null
         and (v_source ->> 'combined_content_sha256') !~ '^[0-9a-f]{64}$' then
        raise exception 'combined_content_sha256 must be a 64-character lowercase hex digest' using errcode = 'P0004';
      end if;

      v_source_id := (v_source ->> 'document_id')::uuid;
      select d.document_type, d.requirement_id into v_source_type, v_source_requirement
      from public.applicant_documents d
      where d.id = v_source_id and d.applicant_id = p_applicant_id;

      if not found then
        raise exception 'source document not found for applicant' using errcode = 'P0002';
      end if;
      if v_source_type is distinct from v_type or v_source_requirement is distinct from v_requirement then
        raise exception 'source documents must belong to the same requirement' using errcode = 'P0004';
      end if;
    end loop;

    if v_front_count <> 1 or v_back_count <> 1 then
      raise exception 'p_source_documents needs exactly one front and one back' using errcode = 'P0004';
    end if;
  end if;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, applicant_document_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, error_code, error_http_status, failure_stage, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    p_status, p_error_code, p_error_http_status, p_failure_stage, p_file_size_bytes, now()
  )
  returning applicant_zvoove_document_exports.id, applicant_zvoove_document_exports.status, applicant_zvoove_document_exports.resolved_at
  into v_new_id, v_new_status, v_new_created_at;

  if p_source_documents is not null then
    insert into public.applicant_zvoove_document_export_sources (
      anchor_document_id, combined_checksum, resolved_resource_type, resolved_resource_id, document_route,
      source_document_id, side, source_sha256, combined_content_sha256, first_export_id
    )
    select
      p_applicant_document_id, p_sha256_checksum, p_resolved_resource_type, p_resolved_resource_id, p_document_route,
      (s ->> 'document_id')::uuid, s ->> 'side', s ->> 'sha256', s ->> 'combined_content_sha256', v_new_id
    from jsonb_array_elements(p_source_documents) s
    on conflict do nothing;
  end if;

  return query select v_new_id, v_new_status, v_new_created_at;
end;
$$;

revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb
) from public;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb
) from anon;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb
) from authenticated;
grant execute on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb
) to service_role;

-- ---------------------------------------------------------------------
-- 3) office_get_document_export_states — combined exports count for both
--    source documents
-- ---------------------------------------------------------------------
create or replace function public.office_get_document_export_states(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  document_id uuid,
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
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  select l.resource_type, l.zvoove_resource_id into v_resource_type, v_resource_id
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id;

  return query
  with rel as (
    -- every export row of the current target that concerns document d:
    -- its own (anchor) rows and the combined exports it is a source of;
    -- a combined export with a superseded source no longer counts.
    select d.id as doc_id, e.status as e_status, e.created_at as e_created_at, e.id as e_id
    from public.applicant_documents d
    join public.applicant_zvoove_document_exports e
      on e.resolved_resource_type = v_resource_type
     and e.resolved_resource_id = v_resource_id
     and (
       e.applicant_document_id = d.id
       or exists (
         select 1 from public.applicant_zvoove_document_export_sources s
         where s.anchor_document_id = e.applicant_document_id
           and s.combined_checksum = e.sha256_checksum
           and s.resolved_resource_type = e.resolved_resource_type
           and s.resolved_resource_id = e.resolved_resource_id
           and s.document_route = e.document_route
           and s.source_document_id = d.id
       )
     )
    where d.applicant_id = p_applicant_id
      and d.status <> 'superseded'
      and not exists (
        select 1
        from public.applicant_zvoove_document_export_sources s
        join public.applicant_documents sd on sd.id = s.source_document_id
        where s.anchor_document_id = e.applicant_document_id
          and s.combined_checksum = e.sha256_checksum
          and s.resolved_resource_type = e.resolved_resource_type
          and s.resolved_resource_id = e.resolved_resource_id
          and s.document_route = e.document_route
          and sd.status = 'superseded'
      )
  )
  select
    d.id,
    case
      when exists (select 1 from rel r where r.doc_id = d.id and r.e_status = 'success') then 'exported'
      when exists (select 1 from rel r where r.doc_id = d.id and r.e_status = 'reconciliation_required') then 'reconciliation_required'
      when (
        select r.e_status
        from rel r
        where r.doc_id = d.id
        order by r.e_created_at desc, r.e_id desc
        limit 1
      ) = 'failed' then 'failed'
      else 'not_exported'
    end,
    v_resource_type
  from public.applicant_documents d
  where d.applicant_id = p_applicant_id
    and d.status <> 'superseded'
  order by d.uploaded_at, d.id;
end;
$$;
