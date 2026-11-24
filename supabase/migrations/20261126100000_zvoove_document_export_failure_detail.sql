-- Employee/candidate document export: persist WHY a paged document-list read failed.
--
-- A file-listing failure was recorded with failure_stage = 'file_listing' only; the cause (HTTP code or
-- which list invariant broke) existed only in the journal. This adds one nullable, closed-vocabulary column
-- and one optional RPC argument. Nothing else changes:
--   * zvoove_export_record_document_result gains p_failure_detail (17th argument, default null). The 16-argument
--     version is dropped and recreated (a changed argument list cannot be replaced in place); every caller
--     passes named arguments and omits the new one, so they keep working unchanged.
--   * Grants are identical: service_role only, no anon/authenticated/public.
--   * No data is rewritten; existing rows keep failure_detail = null.

alter table public.applicant_zvoove_document_exports
  add column failure_detail text;

alter table public.applicant_zvoove_document_exports
  add constraint applicant_zvoove_document_exports_failure_detail_check
    check (
      failure_detail is null
      or failure_detail in ('page_failed', 'invalid_page', 'metadata_inconsistent', 'count_mismatch',
                            'duplicate_records', 'conflicting_duplicate', 'too_many_pages', 'uncomparable_records')
    ),
  add constraint applicant_zvoove_document_exports_success_has_no_detail
    check (status <> 'success' or failure_detail is null);

grant select (failure_detail) on public.applicant_zvoove_document_exports to service_role;

drop function if exists public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb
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
  p_source_documents jsonb default null,
  -- Closed-vocabulary detail of a failure (see the failure_detail check): which paged-list
  -- invariant failed. Never free text, never a response value.
  p_failure_detail text default null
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

  if p_failure_detail is not null
     and p_failure_detail not in ('page_failed', 'invalid_page', 'metadata_inconsistent', 'count_mismatch',
                                  'duplicate_records', 'conflicting_duplicate', 'too_many_pages', 'uncomparable_records') then
    raise exception 'invalid failure_detail: %', p_failure_detail using errcode = 'P0004';
  end if;

  if p_status = 'success' and p_failure_detail is not null then
    raise exception 'success rows must not carry failure_detail' using errcode = 'P0004';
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
    status, error_code, error_http_status, failure_stage, file_size_bytes, resolved_at, failure_detail
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    p_status, p_error_code, p_error_http_status, p_failure_stage, p_file_size_bytes, now(), p_failure_detail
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
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb, text
) from public;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb, text
) from anon;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb, text
) from authenticated;
grant execute on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb, text
) to service_role;
