-- ROLLBACK of 20261126100000_zvoove_document_export_failure_detail.sql.
-- Run with: docker exec -i supabase-db psql -U postgres -At -1 -v ON_ERROR_STOP=1 -v confirm_failure_detail_rollback=1 < rollback-failure-detail.sql
--
-- Restores the 16-argument zvoove_export_record_document_result exactly as 20261031090000_combined_permit_export.sql
-- defined it (the body below is copied from that file, lines 77-266: function, revokes, grant), removes the 17-argument
-- version, and drops the failure_detail column with its two check constraints.
--
-- The ONLY data lost is the stored failure_detail values (a nullable diagnostic column that did not exist before).
-- No export row, status, checksum or evidence is changed or deleted.
-- The previous application build does not need this rollback: it works against the new schema. Run it only if the
-- schema itself must go back. Roll the application back first: the new build sends p_failure_detail when a listing
-- failure has a recorded cause, and the 16-argument function would reject that call.
--
-- SAFETY: manual, psql-only; lives in docs/, never in supabase/migrations; does nothing without
-- -v confirm_failure_detail_rollback=1. Tested only on scratch databases (never on production).
\if :{?confirm_failure_detail_rollback}
\else
  \echo 'Refusing to run: this removes failure_detail. Re-run with -v confirm_failure_detail_rollback=1 if you really mean it.'
  \quit
\endif

do $guard$
declare
  v_rows bigint;
begin
  if to_regprocedure('public.zvoove_export_record_document_result(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb, text)') is null then
    raise exception 'the 17-argument function is not present: nothing to roll back';
  end if;
  select count(*) into v_rows from public.applicant_zvoove_document_exports where failure_detail is not null;
  raise notice 'failure_detail values that will be discarded: %', v_rows;
end
$guard$;

drop function public.zvoove_export_record_document_result(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer, jsonb, text);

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

alter table public.applicant_zvoove_document_exports
  drop constraint applicant_zvoove_document_exports_success_has_no_detail,
  drop constraint applicant_zvoove_document_exports_failure_detail_check,
  drop column failure_detail;
