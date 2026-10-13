-- EIN-01B / M1: additive foundation for the immutable submission snapshot
-- (Einreichungsnachweis). Schema and builders only. The catalog seed follows in
-- 20261026091000 and submit_applicant_onboarding itself is changed in 20261026100000 (M2).
--
-- Adds:
--   1) onboarding_form_versions   immutable registry of questionnaire versions (question
--                                 wording, options, applicability rules, confirmation wording)
--   2) applicant_access_events    append-only access-method evidence, written by triggers on
--                                 public.applicants (fail-open: logging never blocks an applicant)
--   3) applicant_submissions      one immutable snapshot per submitted applicant
--   4) internal builders + get_applicant_submission_for_receipt (single read choke point)
--
-- No IP address, no user agent and no network data is collected (decision for EIN-01B).
-- Additive: nothing existing changes behaviour except the two AFTER triggers on public.applicants,
-- so the migration may be applied before the application is deployed.
--
-- Application-level erasure does not exist. The guarded cascade below is the only way these rows
-- can disappear, as part of deleting the whole applicant; any erasure is a deliberate, reviewed
-- procedure subject to legal retention requirements.

set local lock_timeout = '5s';

-- =======================================================================
-- 0) Shared immutability guard (pattern: 20261022090000_staff_applicant_corrections)
-- =======================================================================
-- UPDATE and TRUNCATE are always refused. DELETE is refused unless it is the foreign-key cascade of
-- deleting the whole applicant (the authorized erasure path): nested inside the FK trigger
-- (pg_trigger_depth() > 1) AND the parent applicant row is already gone. No application path deletes
-- an applicant today; any erasure is a deliberate, reviewed procedure subject to legal retention.
create function public.guard_submission_evidence_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1
     and tg_table_name in ('applicant_access_events', 'applicant_submissions') then
    if not exists (select 1 from public.applicants a where a.id = old.applicant_id) then
      return old;
    end if;
  end if;
  raise exception 'submission evidence is immutable' using errcode = 'P0003';
end;
$$;

revoke all on function public.guard_submission_evidence_immutable() from public, anon, authenticated, service_role;

-- =======================================================================
-- 1) onboarding_form_versions — immutable catalog registry
-- =======================================================================
-- catalog_canonical is the exact text that was reviewed and hashed; `catalog` is its jsonb form for
-- querying (CHECK-tied). catalog_canonical is the catalog's canonical JSON (RFC 8785-style:
-- recursively key-sorted, no whitespace, UTF-8, integers only — lib/utils/canonical-json.ts) and
-- catalog_jcs_sha256 is SHA-256 over its UTF-8 bytes, verified by a CHECK. The application proves
-- which catalog it rendered by passing the same hash; a test recomputes the canonical text from the
-- stored row in Node.
create table public.onboarding_form_versions (
  form_version text primary key
    check (form_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}-v[0-9]+$'),
  catalog_canonical text not null,
  catalog jsonb not null,
  catalog_jcs_sha256 text not null check (catalog_jcs_sha256 ~ '^[0-9a-f]{64}$'),
  -- Legacy five-argument callers cannot confirm a catalog. At most ONE version may be bound for them:
  -- the version whose wording equals what the already-deployed application shows.
  legacy_bound boolean not null default false,
  created_at timestamptz not null default now(),
  constraint onboarding_form_versions_catalog_matches check (catalog = catalog_canonical::jsonb),
  constraint onboarding_form_versions_hash_matches
    check (catalog_jcs_sha256 = encode(sha256(convert_to(catalog_canonical, 'UTF8')), 'hex')),
  constraint onboarding_form_versions_catalog_object check (jsonb_typeof(catalog) = 'object')
);
create unique index onboarding_form_versions_one_legacy_bound
  on public.onboarding_form_versions (legacy_bound) where legacy_bound;

-- =======================================================================
-- 2) applicant_access_events — append-only, with verification basis
-- =======================================================================
-- No foreign keys on the two token references: an ON DELETE SET NULL FK would be an UPDATE and be
-- refused by the guard. They are bare reference ids (public lookup id / row id), never a secret or
-- a hash.
create table public.applicant_access_events (
  seq bigint generated always as identity primary key,       -- deterministic order inside one transaction
  id uuid not null unique default gen_random_uuid(),
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  event_type text not null check (event_type in ('applicant_created', 'session_established')),
  access_method text not null check (access_method in (
    'self_start', 'zvoove_import',
    'invitation_link', 'invitation_reminder_link', 'document_reminder_link', 'recovery_link',
    'unknown')),
  -- How the method was determined:
  --   recorded_reference  the consumed token is referenced by an invitation attempt / reminder row
  --   inferred_shape      deduced from how the applicant row was created (token present or not)
  --   inferred_residual   deduced from the ABSENCE of any such reference (self-service recovery)
  --   none                nothing identifiable
  basis text not null check (basis in ('recorded_reference', 'inferred_shape', 'inferred_residual', 'none')),
  resume_token_id uuid,       -- session generation established by this event (public URL id)
  recovery_token_id uuid,     -- applicant_recovery_tokens.id consumed, when any
  occurred_at timestamptz not null default now(),
  constraint applicant_access_events_type_method check (
    (event_type = 'applicant_created' and access_method in ('self_start', 'zvoove_import', 'unknown'))
    or (event_type = 'session_established'
        and access_method in ('invitation_link', 'invitation_reminder_link', 'document_reminder_link',
                              'recovery_link', 'unknown'))),
  constraint applicant_access_events_method_basis check (
    (access_method in ('invitation_link', 'invitation_reminder_link', 'document_reminder_link')
       and basis = 'recorded_reference')
    or (access_method in ('self_start', 'zvoove_import') and basis = 'inferred_shape')
    or (access_method = 'recovery_link' and basis = 'inferred_residual')
    or (access_method = 'unknown' and basis = 'none'))
);
create index idx_applicant_access_events_applicant on public.applicant_access_events (applicant_id, seq);
create index idx_applicant_access_events_session on public.applicant_access_events (applicant_id, resume_token_id);

-- =======================================================================
-- 3) applicant_submissions — one immutable snapshot per submitted applicant
-- =======================================================================
-- CANONICAL SERIALIZATION: snapshot_canonical is the exact text produced by the builder at submit
-- time (jsonb::text of the built object) and stored verbatim; snapshot_sha256 is SHA-256 over its
-- UTF-8 bytes. The hash therefore never depends on a future PostgreSQL re-serializing jsonb;
-- `snapshot` is only its queryable twin (CHECK-tied). Content rules the builder obeys: no floats
-- (integers only), timestamps as fixed-format UTC strings, values stored exactly as entered (no
-- Unicode normalisation), SQL NULL never emitted (JSON null only).
create table public.applicant_submissions (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null unique references public.applicants (id) on delete cascade,
  submitted_at timestamptz not null,
  snapshot_schema text not null check (snapshot_schema = 'submission-snapshot/1'),
  form_version text not null references public.onboarding_form_versions (form_version) on delete restrict,
  privacy_notice_version text not null check (btrim(privacy_notice_version) <> ''),
  -- confirmed:           the application proved the catalog (hash) and the submitting session
  -- legacy_unconfirmed:  five-argument caller; wording and session NOT confirmed by the caller
  evidence_level text not null check (evidence_level in ('confirmed', 'legacy_unconfirmed')),
  snapshot_canonical text not null check (octet_length(snapshot_canonical) <= 262144),
  snapshot jsonb not null,
  snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  constraint applicant_submissions_snapshot_matches check (snapshot = snapshot_canonical::jsonb),
  constraint applicant_submissions_snapshot_object check (jsonb_typeof(snapshot) = 'object'),
  constraint applicant_submissions_hash_matches
    check (snapshot_sha256 = encode(sha256(convert_to(snapshot_canonical, 'UTF8')), 'hex'))
);

-- Guards + grants -------------------------------------------------------------------------
create trigger guard_onboarding_form_versions_immutable
  before update or delete on public.onboarding_form_versions
  for each row execute function public.guard_submission_evidence_immutable();
create trigger guard_onboarding_form_versions_no_truncate
  before truncate on public.onboarding_form_versions
  for each statement execute function public.guard_submission_evidence_immutable();

create trigger guard_applicant_access_events_immutable
  before update or delete on public.applicant_access_events
  for each row execute function public.guard_submission_evidence_immutable();
create trigger guard_applicant_access_events_no_truncate
  before truncate on public.applicant_access_events
  for each statement execute function public.guard_submission_evidence_immutable();

create trigger guard_applicant_submissions_immutable
  before update or delete on public.applicant_submissions
  for each row execute function public.guard_submission_evidence_immutable();
create trigger guard_applicant_submissions_no_truncate
  before truncate on public.applicant_submissions
  for each statement execute function public.guard_submission_evidence_immutable();

alter table public.onboarding_form_versions enable row level security;
alter table public.applicant_access_events enable row level security;
alter table public.applicant_submissions enable row level security;

revoke all on table public.onboarding_form_versions from public, anon, authenticated, service_role;
revoke all on table public.applicant_access_events from public, anon, authenticated, service_role;
revoke all on table public.applicant_submissions from public, anon, authenticated, service_role;

-- Metadata only. The snapshot (full IBAN / Steuer-ID / SV-Nr / birth data) is readable ONLY through
-- get_applicant_submission_for_receipt. Token references are not granted.
grant select (form_version, catalog_jcs_sha256, legacy_bound, created_at)
  on public.onboarding_form_versions to service_role;
grant select (seq, id, applicant_id, event_type, access_method, basis, occurred_at)
  on public.applicant_access_events to service_role;
grant select (id, applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version,
              evidence_level, snapshot_sha256, created_at)
  on public.applicant_submissions to service_role;

-- =======================================================================
-- 4) Access-event triggers (fail-open for LOGGING ONLY)
-- =======================================================================
create function public.record_applicant_access_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token_id uuid;
  v_method text;
  v_basis text;
begin
  begin
    if tg_op = 'INSERT' then
      -- Inferred from shape: /start creates the row WITH a session token; the Zvoove importers create
      -- it WITHOUT one. Recorded as inferred_shape; pinned by integration tests against the real
      -- creators. (Upgrade path, not in this ticket: creators declare their origin explicitly.)
      insert into public.applicant_access_events
        (applicant_id, event_type, access_method, basis, resume_token_id, occurred_at)
      values (new.id, 'applicant_created',
              case when new.resume_token_id is not null then 'self_start' else 'zvoove_import' end,
              'inferred_shape', new.resume_token_id, pg_catalog.now());
    elsif new.resume_token_id is not null and new.resume_token_id is distinct from old.resume_token_id then
      -- consume_applicant_recovery_token sets consumed_at = now() in THIS transaction immediately
      -- before it rotates the session, so the consumed token is identifiable.
      select t.id into v_token_id
      from public.applicant_recovery_tokens t
      where t.applicant_id = new.id and t.consumed_at = pg_catalog.now()
      order by t.created_at desc
      limit 1;

      if v_token_id is null then
        v_method := 'unknown'; v_basis := 'none';
      elsif exists (select 1 from public.applicant_invitation_attempts a where a.recovery_token_id = v_token_id) then
        v_method := 'invitation_link'; v_basis := 'recorded_reference';
      elsif exists (select 1 from public.applicant_document_reminders r
                    where r.recovery_token_id = v_token_id and r.reminder_type = 'invitation_reminder') then
        v_method := 'invitation_reminder_link'; v_basis := 'recorded_reference';
      elsif exists (select 1 from public.applicant_document_reminders r where r.recovery_token_id = v_token_id) then
        v_method := 'document_reminder_link'; v_basis := 'recorded_reference';
      else
        v_method := 'recovery_link'; v_basis := 'inferred_residual';
      end if;

      insert into public.applicant_access_events
        (applicant_id, event_type, access_method, basis, resume_token_id, recovery_token_id, occurred_at)
      values (new.id, 'session_established', v_method, v_basis, new.resume_token_id, v_token_id, pg_catalog.now());
    end if;
  exception when others then
    -- Logging must never block applicant creation, import or recovery. A gap is visible later as
    -- `not_recorded` in the snapshot; nothing is fabricated.
    raise warning 'applicant access event not recorded (sqlstate %)', sqlstate;
  end;
  return null;
end;
$$;

revoke all on function public.record_applicant_access_event() from public, anon, authenticated, service_role;

create trigger record_applicant_access_event_insert
  after insert on public.applicants
  for each row execute function public.record_applicant_access_event();
create trigger record_applicant_access_event_session
  after update of resume_token_id on public.applicants
  for each row execute function public.record_applicant_access_event();

-- =======================================================================
-- 5) Snapshot builders (internal: no grants). FAIL-CLOSED: any error aborts the submission.
-- =======================================================================
create function public.internal_snapshot_iso(p_ts timestamptz)
returns text
language sql
immutable
set search_path = ''
as $$ select to_char(p_ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;

create function public.internal_snapshot_fill(p_text text, p_year text, p_window_start text)
returns text
language sql
immutable
set search_path = ''
as $$ select replace(replace(p_text, '{year}', p_year), '{window_start}', p_window_start) $$;

-- Rule grammar (jsonb): null/absent = always; {"field":ID,"eq":V}; {"field":ID,"in":[..]};
-- {"field":ID,"answered":bool}; {"all":[..]}; {"any":[..]}. p_values maps field id -> value for
-- APPLICABLE, ANSWERED fields only, so a dependent of a not-applicable field is not applicable.
create function public.internal_snapshot_rule_holds(p_rule jsonb, p_values jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_item jsonb;
  v_actual jsonb;
begin
  if p_rule is null or p_rule = 'null'::jsonb then
    return true;
  end if;
  if p_rule ? 'all' then
    for v_item in select value from jsonb_array_elements(p_rule -> 'all') loop
      if not public.internal_snapshot_rule_holds(v_item, p_values) then return false; end if;
    end loop;
    return true;
  end if;
  if p_rule ? 'any' then
    for v_item in select value from jsonb_array_elements(p_rule -> 'any') loop
      if public.internal_snapshot_rule_holds(v_item, p_values) then return true; end if;
    end loop;
    return false;
  end if;
  v_actual := p_values -> (p_rule ->> 'field');
  if p_rule ? 'eq' then return v_actual is not null and v_actual = p_rule -> 'eq'; end if;
  if p_rule ? 'in' then return v_actual is not null and (p_rule -> 'in') @> jsonb_build_array(v_actual); end if;
  if p_rule ? 'answered' then return (v_actual is not null) = (p_rule ->> 'answered')::boolean; end if;
  raise exception 'unknown snapshot applicability rule' using errcode = 'P0004';
end;
$$;

create function public.internal_build_submission_snapshot(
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
          if v_raw is not null then v_values := v_values || jsonb_build_object(v_field ->> 'id', v_raw); end if;
        elsif v_raw is null then
          v_out := jsonb_build_object('id', v_field ->> 'id', 'label', v_label, 'status', 'not_answered',
                     'required', coalesce((v_field ->> 'required')::boolean, false));
          if coalesce((v_field ->> 'required')::boolean, false) then
            v_missing := v_missing || (v_field ->> 'id');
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

revoke all on function public.internal_snapshot_iso(timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.internal_snapshot_fill(text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.internal_snapshot_rule_holds(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.internal_build_submission_snapshot(
  uuid, text, timestamptz, boolean, boolean, boolean, text, uuid, text)
  from public, anon, authenticated, service_role;

-- =======================================================================
-- 6) Single read choke point for the (later) receipt generator
-- =======================================================================
create function public.get_applicant_submission_for_receipt(p_applicant_id uuid)
returns table (
  submission_id uuid,
  submitted_at timestamptz,
  form_version text,
  evidence_level text,
  snapshot_canonical text,
  snapshot_sha256 text
)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.submitted_at, s.form_version, s.evidence_level, s.snapshot_canonical, s.snapshot_sha256
  from public.applicant_submissions s
  where s.applicant_id = p_applicant_id
$$;

revoke all on function public.get_applicant_submission_for_receipt(uuid) from public, anon, authenticated;
grant execute on function public.get_applicant_submission_for_receipt(uuid) to service_role;
