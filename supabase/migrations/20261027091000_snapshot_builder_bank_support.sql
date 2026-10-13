-- EIN-01C / M2: the submission snapshot builder learns what the bank identification needs.
--
-- Replaces internal_build_submission_snapshot (EIN-01B, 20261026090000) with a definition that
-- is identical for every catalog that does not use the new features, so snapshots built from
-- catalog 2026-10-26-v1 are byte-for-byte what they were. Additions:
--   * field type 'timestamp': rendered in the same fixed UTC text format as every other
--     timestamp in the snapshot (never the session-dependent default of to_jsonb);
--   * derived enum facts carry their value_label (the bank lookup status);
--   * 'empty_label': explicit wording for "nothing published" on a not-answered field
--     (a BIC the Bundesbank directory does not list);
--   * the bank identification is only recorded for the IBAN it describes (the binding trigger
--     of BANK-02 already guarantees it for the stored row; asserted again where the evidence is
--     written). A pair that does not belong together reads "not recorded".
--
-- Nothing here looks a bank up: the builder copies stored values only, so evidence can never be
-- recomputed with a newer directory edition.
--
-- Forward-only; the replaced function keeps its (empty) ACL.

set local lock_timeout = '5s';

create or replace function public.internal_build_submission_snapshot(
  p_applicant_id uuid,
  p_form_version text,
  p_submitted_at timestamptz,
  p_information_correct boolean,
  p_privacy_acknowledged boolean,
  p_authenticity_confirmed boolean,
  p_privacy_notice_version text,
  p_session_resume_token_id uuid,
  p_evidence_level text            -- 'confirmed' | 'legacy_unconfirmed'
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_catalog jsonb;
  v_catalog_sha text;
  v_profile jsonb;
  v_applicant jsonb;
  v_berlin_today date := (p_submitted_at at time zone 'Europe/Berlin')::date;
  v_year text := to_char((p_submitted_at at time zone 'Europe/Berlin')::date, 'YYYY');
  v_window text := to_char(public.internal_prior_agency_window_start(
                     (p_submitted_at at time zone 'Europe/Berlin')::date), 'DD.MM.YYYY');
  v_section jsonb;
  v_field jsonb;
  v_group jsonb;
  v_sections jsonb := '[]'::jsonb;
  v_groups jsonb;
  v_fields jsonb;
  v_values jsonb := '{}'::jsonb;
  v_missing text[] := '{}';
  v_raw jsonb;
  v_applies boolean;
  v_label text;
  v_out jsonb;
  v_option_label text;
  v_offered boolean;
  v_total integer := 0;
  v_applicable integer := 0;
  v_docs jsonb;
  v_outstanding jsonb;
  v_has_doc boolean;
  v_decls jsonb := '[]'::jsonb;
  v_decl jsonb;
  v_presented boolean;
  v_answer boolean;
  v_ev_method text; v_ev_basis text; v_ev_at timestamptz;
  v_origin jsonb; v_first jsonb; v_sub jsonb;
  v_session_count integer;
begin
  select f.catalog, f.catalog_jcs_sha256 into v_catalog, v_catalog_sha
  from public.onboarding_form_versions f where f.form_version = p_form_version;
  if not found then
    raise exception 'unknown form version' using errcode = 'P0004', hint = 'form_version_unknown';
  end if;

  select to_jsonb(p) into v_profile from public.applicant_profiles p where p.applicant_id = p_applicant_id;
  select jsonb_build_object('email', a.email, 'phone', a.phone) into v_applicant
  from public.applicants a where a.id = p_applicant_id;
  if v_profile is null or v_applicant is null then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  -- EIN-01C: a bank identification is only ever recorded for the IBAN it describes. The binding
  -- trigger already guarantees this for the stored row; this is the same rule asserted again
  -- where the evidence is written, so a pair that does not belong together reads "not recorded"
  -- instead of being attached to the wrong IBAN.
  if v_profile ->> 'bank_lookup_status' is not null
     and not public.internal_bank_identification_describes_iban(
           v_profile ->> 'iban', v_profile ->> 'bank_lookup_status', v_profile ->> 'bank_code') then
    v_profile := v_profile || jsonb_build_object(
      'bank_code', null, 'bank_name', null, 'bic', null, 'bank_lookup_status', null,
      'bank_lookup_source', null, 'bank_directory_version', null, 'bank_identified_at', null,
      'bank_identification_origin', null);
  end if;

  -- Questionnaire sections: catalog order, every field exactly once -------------------------
  for v_section in
    select s.value from jsonb_array_elements(v_catalog -> 'sections') with ordinality as s(value, ord) order by s.ord
  loop
    v_fields := '[]'::jsonb;
    v_groups := '[]'::jsonb;

    for v_group in
      select g.value from jsonb_array_elements(coalesce(v_section -> 'groups', '[]'::jsonb))
        with ordinality as g(value, ord) order by g.ord
    loop
      v_groups := v_groups || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'id', v_group ->> 'id',
        'heading', public.internal_snapshot_fill(v_group ->> 'heading', v_year, v_window),
        'help', case when v_group ? 'help'
                     then public.internal_snapshot_fill(v_group ->> 'help', v_year, v_window) end)));
    end loop;

    for v_field in
      select f.value from jsonb_array_elements(v_section -> 'fields') with ordinality as f(value, ord) order by f.ord
    loop
      v_total := v_total + 1;
      v_raw := case v_field -> 'source' ->> 'table'
                 when 'applicant' then v_applicant -> (v_field -> 'source' ->> 'column')
                 else v_profile -> (v_field -> 'source' ->> 'column')
               end;
      if v_raw = 'null'::jsonb or (jsonb_typeof(v_raw) = 'string' and btrim(v_raw #>> '{}') = '') then
        v_raw := null;
      end if;
      if v_raw is not null and v_field ->> 'type' = 'timestamp' then
        v_raw := to_jsonb(public.internal_snapshot_iso((v_raw #>> '{}')::timestamptz));
      end if;

      v_applies := public.internal_snapshot_rule_holds(v_field -> 'applies_when', v_values);
      v_label := public.internal_snapshot_fill(v_field ->> 'label', v_year, v_window);

      if not v_applies then
        -- A question that was not shown never carries a (possibly stale) stored value.
        v_out := jsonb_build_object('id', v_field ->> 'id', 'label', v_label, 'status', 'not_applicable',
                                    'applies_when', v_field -> 'applies_when');
      else
        v_applicable := v_applicable + 1;
        if coalesce(v_field ->> 'kind', 'question') = 'derived' then
          v_out := jsonb_build_object('id', v_field ->> 'id', 'label', v_label,
                     'status', case when v_raw is null then 'not_answered' else 'derived' end,
                     'value', coalesce(v_raw, 'null'::jsonb));
          if v_raw is null and v_field ? 'empty_label' then
            v_out := v_out || jsonb_build_object('empty_label', v_field ->> 'empty_label');
          end if;
          if v_raw is not null and v_field ->> 'type' = 'enum' then
            select o ->> 'label' into v_option_label
            from jsonb_array_elements(coalesce(v_field -> 'options', '[]'::jsonb)) o
            where o -> 'value' = v_raw limit 1;
            v_out := v_out || jsonb_build_object('value_label', coalesce(to_jsonb(v_option_label), 'null'::jsonb));
          end if;
          if v_raw is not null then v_values := v_values || jsonb_build_object(v_field ->> 'id', v_raw); end if;
        elsif v_raw is null then
          v_out := jsonb_build_object('id', v_field ->> 'id', 'label', v_label, 'status', 'not_answered',
                     'required', coalesce((v_field ->> 'required')::boolean, false));
          if coalesce((v_field ->> 'required')::boolean, false) then
            v_missing := v_missing || (v_field ->> 'id');
          end if;
          if v_field ? 'empty_label' then
            v_out := v_out || jsonb_build_object('empty_label', v_field ->> 'empty_label');
          end if;
        else
          v_out := jsonb_build_object('id', v_field ->> 'id', 'label', v_label, 'status', 'answered',
                     'value', v_raw, 'required', coalesce((v_field ->> 'required')::boolean, false));
          if v_field ->> 'type' = 'enum' then
            select o ->> 'label' into v_option_label
            from jsonb_array_elements(coalesce(v_field -> 'options', '[]'::jsonb)
                                      || coalesce(v_field -> 'legacy_options', '[]'::jsonb)) o
            where o -> 'value' = v_raw limit 1;
            select exists (select 1 from jsonb_array_elements(coalesce(v_field -> 'options', '[]'::jsonb)) o
                           where o -> 'value' = v_raw) into v_offered;
            v_out := v_out || jsonb_build_object('value_label', coalesce(to_jsonb(v_option_label), 'null'::jsonb),
                                                 'value_offered', v_offered);
          elsif jsonb_typeof(v_raw) = 'boolean' then
            v_out := v_out || jsonb_build_object('value_label',
              case when (v_raw #>> '{}')::boolean then coalesce(v_field ->> 'true_label', 'Ja')
                   else coalesce(v_field ->> 'false_label', 'Nein') end);
          end if;
          v_values := v_values || jsonb_build_object(v_field ->> 'id', v_raw);
        end if;
        if v_field ? 'sensitivity' then
          v_out := v_out || jsonb_build_object('sensitivity', v_field ->> 'sensitivity');
        end if;
        if v_field ? 'hint' then
          v_out := v_out || jsonb_build_object('hint', v_field ->> 'hint');
        end if;
      end if;

      if v_field ? 'group' then v_out := v_out || jsonb_build_object('group', v_field ->> 'group'); end if;
      v_fields := v_fields || jsonb_build_array(v_out);
    end loop;

    -- No jsonb_strip_nulls here: it would silently drop meaningful JSON nulls inside the fields.
    v_out := jsonb_build_object('id', v_section ->> 'id', 'title', v_section ->> 'title',
                                'groups', v_groups, 'fields', v_fields);
    if v_section ? 'intro' then v_out := v_out || jsonb_build_object('intro', v_section ->> 'intro'); end if;
    v_sections := v_sections || jsonb_build_array(v_out);
  end loop;

  if array_length(v_missing, 1) is not null then
    -- Catalog/RPC drift detector. A parity test proves this cannot fire for a submission that passed the
    -- RPC's own checks; if it ever does, the submission fails rather than record an incomplete receipt.
    raise exception 'snapshot required answers missing' using errcode = 'P0004', hint = 'snapshot_required_missing';
  end if;

  -- Documents as of submission (read once; the same read decides the authenticity question) ----
  select coalesce(jsonb_agg(jsonb_build_object(
           'document_id', d.id,
           'document_type', d.document_type,
           'label', coalesce(v_catalog -> 'document_labels' ->> d.document_type, d.document_type),
           'side', coalesce(to_jsonb(d) -> 'side', 'null'::jsonb),   -- PR #102 column; absent today
           'original_filename', d.original_filename,
           'mime_type', d.mime_type,
           'file_size', d.file_size,
           'status', d.status,
           'uploaded_at', public.internal_snapshot_iso(d.uploaded_at))
         order by d.document_type, d.uploaded_at, d.id), '[]'::jsonb)
  into v_docs
  from public.applicant_documents d
  where d.applicant_id = p_applicant_id
    and d.status in ('uploaded', 'verified', 'rejected')
    and not public.is_retired_document_type(d.document_type);
  v_has_doc := jsonb_array_length(v_docs) > 0;

  select coalesce(jsonb_agg(jsonb_build_object(
           'document_type', r.document_type,
           'label', coalesce(v_catalog -> 'document_labels' ->> r.document_type, r.document_type),
           'is_required', r.is_required)
         order by r.document_type), '[]'::jsonb)
  into v_outstanding
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and not public.is_retired_document_type(r.document_type)
    and not exists (select 1 from public.applicant_documents d
                    where d.requirement_id = r.id and d.status in ('uploaded', 'verified', 'rejected'));

  -- Confirmations: wording from the catalog, answers from validated parameters ---------------
  for v_decl in
    select x.value from jsonb_array_elements(v_catalog -> 'declarations') with ordinality as x(value, ord) order by x.ord
  loop
    v_presented := case v_decl ->> 'presented_when' when 'active_document' then v_has_doc else true end;
    v_answer := case v_decl ->> 'id'
                  when 'declaration.information_correct' then p_information_correct
                  when 'declaration.document_authenticity' then p_authenticity_confirmed
                  when 'declaration.privacy_notice' then p_privacy_acknowledged
                  else null
                end;
    if v_decl ->> 'id' not in ('declaration.information_correct', 'declaration.document_authenticity',
                               'declaration.privacy_notice') then
      raise exception 'unknown declaration id in catalog' using errcode = 'P0004', hint = 'declaration_unknown';
    end if;
    if v_presented and v_answer is distinct from true then
      raise exception 'required declarations are not confirmed' using errcode = 'P0004';
    end if;
    v_decls := v_decls || jsonb_build_array(jsonb_build_object(
      'id', v_decl ->> 'id',
      'group_heading', coalesce(v_decl -> 'group_heading', 'null'::jsonb),
      'group_help', coalesce(v_decl -> 'group_help', 'null'::jsonb),
      'wording_plain', v_decl ->> 'wording_plain',
      'wording_segments', v_decl -> 'wording_segments',
      'presented', v_presented,
      'status', case when v_presented then 'confirmed' else 'not_presented' end,
      'answer', case when v_presented then to_jsonb(true) else 'null'::jsonb end,
      'confirmed_at', case when v_presented then to_jsonb(public.internal_snapshot_iso(p_submitted_at))
                           else 'null'::jsonb end));
  end loop;

  -- Access evidence: facts + how each was established. Never an identity claim. ----------------
  select e.access_method, e.basis, e.occurred_at into v_ev_method, v_ev_basis, v_ev_at
  from public.applicant_access_events e
  where e.applicant_id = p_applicant_id and e.event_type = 'applicant_created'
  order by e.seq limit 1;
  v_origin := case when v_ev_method is null then jsonb_build_object('status', 'not_recorded')
                   else jsonb_build_object('status', 'recorded', 'method', v_ev_method, 'basis', v_ev_basis,
                                           'at', public.internal_snapshot_iso(v_ev_at)) end;
  v_ev_method := null;

  select e.access_method, e.basis, e.occurred_at into v_ev_method, v_ev_basis, v_ev_at
  from public.applicant_access_events e
  where e.applicant_id = p_applicant_id
    and (e.event_type = 'session_established' or e.access_method = 'self_start')
  order by e.seq limit 1;
  v_first := case when v_ev_method is null then jsonb_build_object('status', 'not_recorded')
                  else jsonb_build_object('status', 'recorded', 'method', v_ev_method, 'basis', v_ev_basis,
                                          'at', public.internal_snapshot_iso(v_ev_at)) end;
  v_ev_method := null;

  select count(*) into v_session_count
  from public.applicant_access_events e
  where e.applicant_id = p_applicant_id
    and (e.event_type = 'session_established' or e.access_method = 'self_start');

  if p_session_resume_token_id is not null then
    select e.access_method, e.basis, e.occurred_at into v_ev_method, v_ev_basis, v_ev_at
    from public.applicant_access_events e
    where e.applicant_id = p_applicant_id and e.resume_token_id = p_session_resume_token_id
    order by e.seq desc limit 1;
  end if;
  v_sub := case when v_ev_method is null then jsonb_build_object('status', 'not_recorded')
                else jsonb_build_object('status', 'recorded', 'method', v_ev_method, 'basis', v_ev_basis,
                                        'established_at', public.internal_snapshot_iso(v_ev_at),
                                        'linked_to_submission_by', 'resume_token_match') end;

  return jsonb_build_object(
    'schema', 'submission-snapshot/1',
    'form_version', p_form_version,
    'catalog_sha256', v_catalog_sha,
    'submitted_at', public.internal_snapshot_iso(p_submitted_at),
    'applicant_ref', p_applicant_id,
    'context', jsonb_build_object('berlin_date', v_berlin_today, 'year', v_year::integer,
                                  'prior_agency_window_start', v_window),
    -- `version` is what the caller recorded as acknowledged. The document path and hash are only
    -- asserted when it equals the privacy notice version the catalog's wording refers to (the strict
    -- v2 entry point refuses a mismatch; a legacy caller's mismatch is recorded, not hidden).
    'privacy_notice', jsonb_build_object(
      'version', p_privacy_notice_version,
      'catalog_version', v_catalog -> 'privacy_notice' ->> 'version',
      'consistent_with_catalog', (p_privacy_notice_version = v_catalog -> 'privacy_notice' ->> 'version'),
      'document_path', case when p_privacy_notice_version = v_catalog -> 'privacy_notice' ->> 'version'
                            then v_catalog -> 'privacy_notice' ->> 'document_path' end,
      'document_sha256', case when p_privacy_notice_version = v_catalog -> 'privacy_notice' ->> 'version'
                              then v_catalog -> 'privacy_notice' ->> 'document_sha256' end),
    'sections', v_sections,
    'documents', jsonb_build_object('as_of_submission', v_docs, 'outstanding', v_outstanding),
    'declarations', v_decls,
    'access', jsonb_build_object('origin', v_origin, 'first_session', v_first, 'submission_session', v_sub,
                                 'sessions_established', v_session_count),
    'identity_assurance', jsonb_build_object('level', 'none',
                                             'statement', v_catalog -> 'evidence_statements' ->> 'identity_assurance'),
    'network', jsonb_build_object('status', 'not_collected', 'reason', 'policy_pending'),
    'capture', jsonb_build_object(
      'evidence_level', p_evidence_level,
      'catalog_confirmed_by_caller', (p_evidence_level = 'confirmed'),
      'fields_total', v_total, 'fields_applicable', v_applicable));
end;
$$;
