-- Incremental Zvoove export: applicant/profile export no longer waits for
-- documents, and documents can be exported later, independently.
--
-- Business rules this migration implements:
--
--   * export_ready means "Office approved the applicant/profile transfer
--     to Zvoove". It no longer requires any document to be present or
--     verified. Document review itself (verify / reject / Nachreichung)
--     is unchanged.
--   * exported means "the applicant/profile reached Zvoove". It says
--     nothing about documents: a full export attempt whose structured
--     phase succeeded (or was already current) moves the workflow to
--     exported even when a document transfer failed, needs reconciliation
--     or is still outstanding. Such an attempt is recorded as
--     'partial_success' — attempt history and workflow status
--     intentionally describe different facts.
--   * A later, explicit "documents_only" attempt (exported workflow only)
--     transfers newly verified documents. It uses the same per-applicant
--     claim as the full export, so the two can never run concurrently,
--     and it can never change the workflow.
--
-- Additive / minimally destructive:
--   * applicant_zvoove_export_attempts gains one column (scope); every
--     existing row reads as 'full'.
--   * zvoove_export_acquire_claim is replaced under a new signature (one
--     defaulted trailing parameter — a different argument-type list, so
--     the old signature is dropped explicitly); grants are re-applied to
--     service_role only.
--   * zvoove_export_finalize_attempt, office_transition_applicant_workflow,
--     office_list_export_activity and office_get_zvoove_export_attempt are
--     CREATE OR REPLACE against unchanged signatures (grants preserved).
--   * one new read-only RPC, office_get_document_export_states.
--   * applicant_required_documents_verified is left untouched (still a
--     valid read-only predicate; it just no longer gates anything).
--
-- No data is written or backfilled. In particular no per-document export
-- evidence is inferred for historical applicants.

-- =========================================================================
-- 1) applicant_zvoove_export_attempts.scope
-- =========================================================================
alter table public.applicant_zvoove_export_attempts
  add column scope text not null default 'full'
    constraint applicant_zvoove_export_attempts_scope_check
    check (scope in ('full', 'documents_only'));

grant select (scope) on public.applicant_zvoove_export_attempts to service_role;

-- =========================================================================
-- 2) office_transition_applicant_workflow — the export_ready transition no
--    longer requires verified documents. Every other behavior is
--    byte-for-byte the definition from
--    20260927090000_zvoove_document_export.sql minus its section that
--    raised P0006.
-- =========================================================================
create or replace function public.office_transition_applicant_workflow(
  p_applicant_id uuid,
  p_target_status text,
  p_office_user_id uuid,
  p_clarification_reason text default null,
  p_office_branch public.branch_enum default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current public.office_workflow_status_enum;
  v_target public.office_workflow_status_enum;
  v_allowed boolean;
  v_trimmed_reason text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_target_status not in ('missing_info_requested', 'supplied', 'export_ready') then
    raise exception 'invalid target workflow status' using errcode = 'P0004';
  end if;
  v_target := p_target_status::public.office_workflow_status_enum;

  select a.status into v_applicant_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'submitted' then
    raise exception 'applicant is not in an active review state'
      using errcode = 'P0003';
  end if;

  select status into v_current
  from public.applicant_office_workflow
  where applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  v_allowed :=
    (v_current = 'new' and v_target = 'missing_info_requested')
    or (v_current = 'new' and v_target = 'export_ready')
    or (v_current = 'missing_info_requested' and v_target = 'supplied')
    or (v_current = 'supplied' and v_target = 'missing_info_requested')
    or (v_current = 'supplied' and v_target = 'export_ready');

  if not v_allowed then
    raise exception 'transition from % to % is not allowed', v_current, v_target
      using errcode = 'P0003';
  end if;

  if v_target = 'missing_info_requested' then
    v_trimmed_reason := btrim(p_clarification_reason);
    if v_trimmed_reason is null or v_trimmed_reason = '' then
      raise exception 'clarification reason is required'
        using errcode = 'P0004';
    end if;
    if char_length(v_trimmed_reason) > 2000 then
      raise exception 'clarification reason is too long'
        using errcode = 'P0004';
    end if;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id, clarification_reason = v_trimmed_reason
    where applicant_id = p_applicant_id;
  else
    v_trimmed_reason := null;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id
    where applicant_id = p_applicant_id;
  end if;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, v_current, v_target, p_office_user_id, v_trimmed_reason);

  return p_applicant_id;
end;
$$;

-- =========================================================================
-- 3) zvoove_export_acquire_claim — explicit, validated scope.
--
--    'full'            requires workflow export_ready (unchanged rule);
--                      the required-document gate is gone.
--    'documents_only'  requires workflow exported.
--
--    Everything else is unchanged from
--    20261001090000_zvoove_personalnummer_provenance.sql: branch check,
--    link lookup (P0002 for nonexistent / wrong branch / no link — never
--    an existence oracle), single per-applicant claim on zvoove_links
--    with the same 5-minute staleness, abandonment of a stale claim's
--    pending attempt, personalnummer_source in the result.
--
--    A caller that omits p_scope gets 'full', i.e. today's behavior.
-- =========================================================================
drop function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid);

create function public.zvoove_export_acquire_claim(
  p_applicant_id uuid,
  p_office_branch public.branch_enum,
  p_office_user_id uuid,
  p_scope text default 'full'
)
returns table (
  export_claim_token uuid,
  export_attempt_id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum,
  personalnummer_source text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workflow_status public.office_workflow_status_enum;
  v_current public.zvoove_links;
  v_link public.zvoove_links;
  v_had_previous_claim boolean;
  v_previous_claim_token uuid;
  v_attempt_id uuid;
  v_abandoned_attempt_id uuid;
begin
  if p_applicant_id is null or p_office_branch is null then
    raise exception 'p_applicant_id and p_office_branch are required' using errcode = 'P0004';
  end if;

  if p_scope is null or p_scope not in ('full', 'documents_only') then
    raise exception 'p_scope must be full or documents_only' using errcode = 'P0004';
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

  select w.status into v_workflow_status
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant is not exportable' using errcode = 'P0003';
  end if;

  if p_scope = 'full' and v_workflow_status <> 'export_ready' then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  if p_scope = 'documents_only' and v_workflow_status <> 'exported' then
    raise exception 'applicant has not been exported'
      using errcode = 'P0003';
  end if;

  select l.* into v_current
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'zvoove link not found for applicant %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if not (
    v_current.export_claim_token is null
    or v_current.export_claimed_at < now() - public.zvoove_export_claim_staleness_threshold()
  ) then
    -- A live, non-stale claim is already held by someone else — a
    -- routine, expected concurrency outcome, not a failure. Zero rows
    -- returned, no exception, no attempt row created, nothing finalized.
    -- Applies equally across scopes: a full export and a documents-only
    -- export share this one claim.
    return;
  end if;

  v_had_previous_claim := v_current.export_claim_token is not null;
  v_previous_claim_token := v_current.export_claim_token;

  update public.zvoove_links l
  set export_claim_token = gen_random_uuid(), export_claimed_at = now()
  where l.applicant_id = p_applicant_id
  returning l.* into v_link;

  if v_had_previous_claim then
    update public.applicant_zvoove_export_attempts att
    set status = 'failed', error_code = 'claim_abandoned', resolved_at = now()
    where att.applicant_id = p_applicant_id
      and att.claim_token = v_previous_claim_token
      and att.status = 'pending'
    returning att.id into v_abandoned_attempt_id;

    if not found then
      raise exception 'stale export claim % for applicant % had no matching pending export attempt to abandon',
        v_previous_claim_token, p_applicant_id
        using errcode = 'P0005';
    end if;
  end if;

  insert into public.applicant_zvoove_export_attempts (
    applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id,
    initiated_by, claim_token, status, scope
  ) values (
    v_link.applicant_id, v_link.personalnummer, v_link.resource_type, v_link.zvoove_resource_id,
    p_office_user_id, v_link.export_claim_token, 'pending', p_scope
  )
  returning id into v_attempt_id;

  return query
  select v_link.export_claim_token, v_attempt_id, v_link.applicant_id, v_link.personalnummer,
    v_link.resource_type, v_link.zvoove_resource_id, v_link.zvoove_office_id, v_link.branch,
    v_link.personalnummer_source;
end;
$$;

revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text) from public;
revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text) from anon;
revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text) from authenticated;
grant execute on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text) to service_role;

-- =========================================================================
-- 4) zvoove_export_finalize_attempt — scope-aware workflow transition.
--
--    The attempt's own scope (read from the pending attempt row this
--    claim owns, never a caller-supplied value) decides:
--      full            success / already_current / partial_success move
--                      the workflow export_ready -> exported.
--                      partial_success is only ever produced after the
--                      structured phase succeeded, so it counts as an
--                      applicant export; failed / verification_failed
--                      never move it.
--      documents_only  never touches the workflow.
--
--    The claim release, fencing (claim token must match, attempt must
--    still be pending) and every validation are unchanged from
--    20260927090000_zvoove_document_export.sql.
-- =========================================================================
create or replace function public.zvoove_export_finalize_attempt(
  p_claim_token uuid,
  p_status text,
  p_error_code text default null,
  p_attempted_fields text[] default '{}',
  p_resolved_resource_type text default null,
  p_resolved_resource_id text default null
)
returns table (
  id uuid,
  applicant_id uuid,
  status text,
  resolved_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_link public.zvoove_links;
  v_attempt_id uuid;
  v_resolved_at timestamptz;
  v_initiated_by uuid;
  v_scope text;
begin
  if p_claim_token is null then
    raise exception 'p_claim_token is required' using errcode = 'P0004';
  end if;

  if p_status not in ('success', 'already_current', 'verification_failed', 'failed', 'partial_success') then
    raise exception 'invalid finalize status: %', p_status using errcode = 'P0004';
  end if;

  if p_resolved_resource_type is not null and p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  update public.zvoove_links l
  set export_claim_token = null, export_claimed_at = null
  where l.export_claim_token = p_claim_token
  returning l.* into v_link;

  if not found then
    raise exception 'export claim not found or already finalized' using errcode = 'P0002';
  end if;

  update public.applicant_zvoove_export_attempts att
  set
    status = p_status,
    error_code = p_error_code,
    attempted_fields = p_attempted_fields,
    resolved_resource_type = coalesce(p_resolved_resource_type, att.resolved_resource_type),
    resolved_zvoove_resource_id = coalesce(p_resolved_resource_id, att.resolved_zvoove_resource_id),
    resolved_at = now()
  where att.applicant_id = v_link.applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
  returning att.id, att.resolved_at, att.initiated_by, att.scope
  into v_attempt_id, v_resolved_at, v_initiated_by, v_scope;

  if not found then
    raise exception 'pending export attempt not found for this claim' using errcode = 'P0002';
  end if;

  if v_scope = 'full' and p_status in ('success', 'already_current', 'partial_success') then
    update public.applicant_office_workflow w
    set status = 'exported', last_changed_by = v_initiated_by
    where w.applicant_id = v_link.applicant_id
      and w.status = 'export_ready';

    if found then
      insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
      values (v_link.applicant_id, 'export_ready', 'exported', v_initiated_by, null);
    end if;
  end if;

  return query select v_attempt_id, v_link.applicant_id, p_status, v_resolved_at;
end;
$$;

-- =========================================================================
-- 5) office_get_document_export_states — per-document Zvoove export state
--    for the Office applicant detail page.
--
--    One row per CURRENT (non-superseded) document of the applicant. The
--    state is derived only from existing per-document export evidence
--    (applicant_zvoove_document_exports), against the applicant's CURRENT
--    Zvoove target (the zvoove_links resource type/id) — the same target
--    the export idempotency key uses, so "exported" here means exactly
--    "the export would skip this document":
--
--      exported                 a 'success' row exists for the document
--                               and the current target
--      reconciliation_required  otherwise, an unresolved
--                               'reconciliation_required' row exists
--      failed                   otherwise, the most recent row is 'failed'
--      not_exported             no evidence
--
--    Nothing is inferred from the workflow status, ZIP downloads or
--    applicant-level attempts. Branch-scoped inside the function: a
--    nonexistent applicant and another branch's applicant are the same
--    P0002. Returns the target resource TYPE only (needed to decide route
--    support), never resource ids, checksums, Kontakt/contact ids, claim
--    tokens or storage paths.
-- =========================================================================
create function public.office_get_document_export_states(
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
  select
    d.id,
    case
      when exists (
        select 1 from public.applicant_zvoove_document_exports e
        where e.applicant_document_id = d.id
          and e.resolved_resource_type = v_resource_type
          and e.resolved_resource_id = v_resource_id
          and e.status = 'success'
      ) then 'exported'
      when exists (
        select 1 from public.applicant_zvoove_document_exports e
        where e.applicant_document_id = d.id
          and e.resolved_resource_type = v_resource_type
          and e.resolved_resource_id = v_resource_id
          and e.status = 'reconciliation_required'
      ) then 'reconciliation_required'
      when (
        select e.status
        from public.applicant_zvoove_document_exports e
        where e.applicant_document_id = d.id
          and e.resolved_resource_type = v_resource_type
          and e.resolved_resource_id = v_resource_id
        order by e.created_at desc, e.id desc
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

revoke all on function public.office_get_document_export_states(uuid, public.branch_enum) from public;
revoke all on function public.office_get_document_export_states(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_document_export_states(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_document_export_states(uuid, public.branch_enum) to service_role;

-- =========================================================================
-- 6) Exportverlauf: expose the attempt scope. Both functions are
--    CREATE OR REPLACE against unchanged signatures and return shapes;
--    the only change is one additional 'scope' key in the returned JSON
--    (and the scope column in the combined list's entries CTE).
-- =========================================================================
create or replace function public.office_list_export_activity(
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_offset integer;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with entries as (
    select
      'zip'::text as kind,
      h.id as entry_id,
      h.applicant_id,
      h.generated_at as occurred_at,
      h.generated_by as actor_id,
      h.generated_filename,
      h.export_version,
      null::text as status,
      null::text as error_code,
      null::text as personalnummer,
      null::text[] as attempted_fields,
      null::text as scope
    from public.applicant_export_history h
    join public.applicant_profiles p on p.applicant_id = h.applicant_id
    where p.branch = p_office_branch

    union all

    select
      'zvoove'::text,
      a.id,
      a.applicant_id,
      a.created_at,
      a.initiated_by,
      null::text,
      null::integer,
      a.status,
      a.error_code,
      a.personalnummer,
      a.attempted_fields,
      a.scope
    from public.applicant_zvoove_export_attempts a
    join public.applicant_profiles p on p.applicant_id = a.applicant_id
    where p.branch = p_office_branch
  ),
  counted as (
    select count(*) as row_count from entries
  ),
  paged as (
    select e.*
    from entries e
    order by e.occurred_at desc, e.kind asc, e.entry_id desc
    limit p_page_size
    offset v_offset
  ),
  enriched as (
    select
      pg.kind,
      pg.entry_id,
      pg.occurred_at,
      jsonb_build_object(
        'kind', pg.kind,
        'entry_id', pg.entry_id,
        'applicant_id', pg.applicant_id,
        'first_name', p.first_name,
        'last_name', p.last_name,
        'occurred_at', pg.occurred_at,
        'actor_name', u.full_name,
        'generated_filename', pg.generated_filename,
        'export_version', pg.export_version,
        'status', pg.status,
        'scope', pg.scope,
        'error_code', pg.error_code,
        'personalnummer', pg.personalnummer,
        'attempted_fields', pg.attempted_fields,
        'documents_total', docs.documents_total,
        'documents_succeeded', docs.documents_succeeded,
        'documents_failed', docs.documents_failed,
        'documents_reconciliation_required', docs.documents_reconciliation_required
      ) as item
    from paged pg
    join public.applicant_profiles p on p.applicant_id = pg.applicant_id
    left join public.office_users u on u.id = pg.actor_id
    left join lateral (
      select
        count(*) as documents_total,
        count(*) filter (where d.status = 'success') as documents_succeeded,
        count(*) filter (where d.status = 'failed') as documents_failed,
        count(*) filter (where d.status = 'reconciliation_required') as documents_reconciliation_required
      from public.applicant_zvoove_document_exports d
      where d.export_attempt_id = pg.entry_id
    ) docs on pg.kind = 'zvoove'
  )
  select
    coalesce(
      (select jsonb_agg(en.item order by en.occurred_at desc, en.kind asc, en.entry_id desc) from enriched en),
      '[]'::jsonb
    ) as items,
    (select c.row_count from counted c) as total_count;
end;
$$;

create or replace function public.office_get_zvoove_export_attempt(
  p_attempt_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  attempt jsonb
)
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
            'document_type', ad.document_type,
            'document_route', d.document_route,
            'status', d.status,
            'error_code', d.error_code,
            'error_http_status', d.error_http_status,
            'created_at', d.created_at
          )
          order by d.created_at asc, d.id asc
        )
        from public.applicant_zvoove_document_exports d
        join public.applicant_documents ad on ad.id = d.applicant_document_id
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
