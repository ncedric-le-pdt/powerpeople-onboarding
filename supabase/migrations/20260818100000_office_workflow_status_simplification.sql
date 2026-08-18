-- Applicant/Office UX refinement — Change 5: simplify the Office review
-- workflow from 6 states to 4.
--
-- Inspection findings (per the ticket's own "list every current status
-- and every place it's used before changing anything" instruction):
--   - Current office_workflow_status_enum (20260814090000): submitted,
--     in_review, clarification_required, applicant_corrected, approved,
--     export_ready — German labels Eingereicht/In Prüfung/Rückfrage
--     erforderlich/Bewerber korrigiert/Freigegeben/Exportbereit
--     (lib/office/applicant-labels.ts).
--   - "In Bearbeitung" does NOT exist as an Office workflow status
--     anywhere in this codebase — it is the unrelated applicant *technical*
--     status label for applicants.status = 'in_progress'
--     (APPLICANT_STATUS_LABELS, a separate enum this migration does not
--     touch). Nothing is removed under that name here, since there is
--     nothing to remove.
--   - Every reference to the 6 workflow values was traced before writing
--     this migration: the enum itself; applicant_office_workflow.status;
--     applicant_workflow_events.from_status/to_status plus its
--     reason-required-for-clarification CHECK constraint;
--     office_transition_applicant_workflow's allowlist + transition
--     matrix; office_get_applicant_workflow/..._history's return types;
--     office_get_dashboard_summary's six per-status counts and its
--     attention-item priority ranking; office_list_applicants'
--     p_workflow_status allowlist; office_record_applicant_export's
--     'export_ready' eligibility check (unaffected — see below);
--     submit_applicant_onboarding's initial 'submitted' insert (defined
--     twice — 20260814090000 and re-created byte-for-byte, for unrelated
--     reasons, by 20260818090000 — both are superseded here by one fresh
--     create or replace); and the full app layer (updated separately in
--     this ticket's next task).
--
-- Old -> new status mapping (applied identically to every existing
-- applicant_office_workflow.status row and to every historical
-- applicant_workflow_events.from_status/to_status value — no row is left
-- containing a removed enum value):
--
--   submitted              -> new
--   in_review              -> new
--   clarification_required -> missing_info_requested
--   applicant_corrected    -> supplied
--   approved               -> export_ready
--   export_ready           -> export_ready
--
-- Reasoning:
--   - submitted/in_review both collapse to 'new' ("Neu" — newly submitted,
--     Office has not yet requested anything from the applicant"). Nothing
--     observable ever distinguished "just submitted" from "Office opened
--     it but hasn't asked for anything yet" in the applicant-facing or
--     Office-facing UI, and the ticket explicitly removes "In Prüfung" —
--     so both fold into the one state that precedes any Office request.
--   - clarification_required -> missing_info_requested ("In Nachreichung"
--     — Office requested missing/changed information) and
--     applicant_corrected -> supplied ("Nachgereicht" — the applicant
--     subsequently supplied it) are direct, lossless renames of the same
--     underlying concept; clarification_reason keeps its existing column
--     and meaning unchanged.
--   - approved -> export_ready: the ticket removes "Freigegeben" as its
--     own state. In the old model 'approved' had exactly one outgoing
--     edge (-> export_ready) and represented "Office has decided this
--     submission is acceptable" — under the new model that decision *is*
--     marking export_ready (the new transition matrix allows both
--     new -> export_ready and supplied -> export_ready directly, so the
--     separate intermediate approval step is no longer a distinct
--     workable state). Mapping every existing 'approved' row straight to
--     'export_ready' is the only mapping that does not silently strand
--     already-approved applicants behind a state Office can no longer
--     reach without re-deciding a decision that was already made.
--
-- New target flow (the smallest real workflow that satisfies the ticket's
-- explicit extra edges — "direct Neu -> Exportbereit may be needed" and
-- "Nachgereicht -> In Nachreichung may be needed"):
--
--   new -------------------------------> export_ready   (nothing missing)
--   new -> missing_info_requested -> supplied -> export_ready
--                    ^                     |
--                    +---------------------+   (another correction needed)
--
-- Five edges, four states — half the states and one fewer edge than the
-- old six-state, six-edge machine. 'new' is never a client-requested
-- transition target (only submit_applicant_onboarding creates it), same
-- as 'submitted' before it.
--
-- What is NOT affected by this migration:
--   - office_record_applicant_export (20260816090000): its eligibility
--     check compares the workflow row's status to the literal
--     'export_ready', which is the one value name this migration keeps
--     unchanged, and it references the enum only inside a `declare` block
--     (resolved by name at call time, not bound to a stored type OID) —
--     so it keeps working, untouched, against the new 4-value enum with
--     zero edits.
--   - applicants.status (applicant_status_enum) and every RPC that reads
--     only it — completely separate enum, not overloaded here, matching
--     the ticket's explicit "do not overload applicants.status"
--     instruction.
--   - office_get_applicant_detail — never referenced workflow status at
--     all (Office loads it separately via office_get_applicant_workflow).

-- ---------------------------------------------------------------------
-- 1) Swap the enum: rename the old type out of the way, create the new
--    4-value type under the original name. Renaming (not dropping) the
--    old type first lets every existing table row and dependent function
--    keep resolving successfully while the column migration below runs;
--    the old type is only actually dropped once nothing depends on it
--    any more (step 4).
-- ---------------------------------------------------------------------
alter type public.office_workflow_status_enum rename to office_workflow_status_enum_old;

create type public.office_workflow_status_enum as enum (
  'new', 'missing_info_requested', 'supplied', 'export_ready'
);

-- ---------------------------------------------------------------------
-- 2) Migrate applicant_office_workflow.status to the new type, applying
--    the mapping above. add-populate-drop-rename (not a direct
--    `alter column ... type ... using case ...`) so the CASE expression
--    is explicit and reviewable, and so a mapping bug fails loudly at
--    migration time (a NULL from an unmapped value trips the NOT NULL
--    constraint added below) rather than silently miscasting.
-- ---------------------------------------------------------------------
alter table public.applicant_office_workflow
  add column status_new public.office_workflow_status_enum;

update public.applicant_office_workflow
set status_new = (
  case status::text
    when 'submitted' then 'new'
    when 'in_review' then 'new'
    when 'clarification_required' then 'missing_info_requested'
    when 'applicant_corrected' then 'supplied'
    when 'approved' then 'export_ready'
    when 'export_ready' then 'export_ready'
  end
)::public.office_workflow_status_enum;

alter table public.applicant_office_workflow
  alter column status_new set not null;

alter table public.applicant_office_workflow
  drop column status;

alter table public.applicant_office_workflow
  rename column status_new to status;

-- Dropping the old `status` column drops its column-level grant too
-- (grants are tracked per-column) — the rest of the table's original
-- grant (applicant_id, clarification_reason, last_changed_by, created_at,
-- updated_at) is untouched since those columns were never dropped.
grant select (status) on public.applicant_office_workflow to service_role;

-- ---------------------------------------------------------------------
-- 3) Migrate applicant_workflow_events.from_status/to_status the same
--    way. from_status is nullable (null only for the original submission
--    event) — the CASE has no ELSE, so a null input stays null (no WHEN
--    matches NULL, and a CASE without ELSE evaluates to NULL when nothing
--    matches, which is exactly the desired passthrough here). to_status
--    is NOT NULL today, so every existing row is guaranteed to match one
--    of the six mapped values; the NOT NULL constraint re-added below is
--    still a real safety net, not just documentation, in case some other
--    value ever slipped in.
--
--    The reason-required-for-clarification CHECK constraint references
--    to_status by name and must be dropped before to_status can be
--    dropped (it is a two-column constraint — to_status and reason — so
--    it is not silently removed by dropping to_status alone; Postgres
--    would instead refuse the drop). It is re-added afterwards against
--    the renamed value.
-- ---------------------------------------------------------------------
alter table public.applicant_workflow_events
  drop constraint applicant_workflow_events_reason_required_for_clarification;

alter table public.applicant_workflow_events
  add column from_status_new public.office_workflow_status_enum,
  add column to_status_new public.office_workflow_status_enum;

update public.applicant_workflow_events
set
  from_status_new = (
    case from_status::text
      when 'submitted' then 'new'
      when 'in_review' then 'new'
      when 'clarification_required' then 'missing_info_requested'
      when 'applicant_corrected' then 'supplied'
      when 'approved' then 'export_ready'
      when 'export_ready' then 'export_ready'
    end
  )::public.office_workflow_status_enum,
  to_status_new = (
    case to_status::text
      when 'submitted' then 'new'
      when 'in_review' then 'new'
      when 'clarification_required' then 'missing_info_requested'
      when 'applicant_corrected' then 'supplied'
      when 'approved' then 'export_ready'
      when 'export_ready' then 'export_ready'
    end
  )::public.office_workflow_status_enum;

alter table public.applicant_workflow_events
  alter column to_status_new set not null;

alter table public.applicant_workflow_events
  drop column from_status,
  drop column to_status;

alter table public.applicant_workflow_events
  rename column from_status_new to from_status;

alter table public.applicant_workflow_events
  rename column to_status_new to to_status;

grant select (from_status, to_status) on public.applicant_workflow_events to service_role;

alter table public.applicant_workflow_events
  add constraint applicant_workflow_events_reason_required_for_clarification
  check (to_status <> 'missing_info_requested' or reason is not null);

-- Note on historical fidelity: collapsing submitted+in_review into one
-- 'new' state means a pre-migration submitted -> in_review event now
-- reads as new -> new in the history log — an honest (if visually
-- redundant) record of what actually happened under the old model, not
-- fabricated data. No such self-transition can be produced going forward
-- — office_transition_applicant_workflow's new matrix (below) has no
-- edge from a state to itself.

-- ---------------------------------------------------------------------
-- 4) Now that no table column references the old type, drop the two
--    functions whose *signature* (return type) still binds to the old
--    type's OID (a function's return-type binding is fixed at creation
--    time; body-only references to a type-by-name, e.g. inside a
--    `declare` block, are not catalogued as a dependency and do not need
--    this treatment — see office_transition_applicant_workflow and
--    office_record_applicant_export below). Both are recreated in step 6
--    against the new type. Only then can the old type itself be dropped.
-- ---------------------------------------------------------------------
drop function public.office_get_applicant_workflow(uuid);
drop function public.office_get_applicant_workflow_history(uuid);

drop type public.office_workflow_status_enum_old;

-- ---------------------------------------------------------------------
-- 5) office_transition_applicant_workflow — new allowlist + transition
--    matrix. Signature (uuid, text, uuid, text) and return type (uuid)
--    are unchanged, so this is `create or replace`, not drop+create.
-- ---------------------------------------------------------------------
create or replace function public.office_transition_applicant_workflow(
  p_applicant_id uuid,
  p_target_status text,
  p_office_user_id uuid,
  p_clarification_reason text default null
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
  if p_target_status not in ('missing_info_requested', 'supplied', 'export_ready') then
    raise exception 'invalid target workflow status' using errcode = 'P0004';
  end if;
  v_target := p_target_status::public.office_workflow_status_enum;

  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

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

revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text) from public;
revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text) from anon;
revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text) from authenticated;
grant execute on function public.office_transition_applicant_workflow(uuid, text, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 6) office_get_applicant_workflow / office_get_applicant_workflow_history
--    — recreated against the new type (dropped in step 4). Body logic is
--    otherwise unchanged from 20260814090000.
-- ---------------------------------------------------------------------
create function public.office_get_applicant_workflow(
  p_applicant_id uuid
)
returns table (
  status public.office_workflow_status_enum,
  clarification_reason text,
  last_changed_by uuid,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    w.status,
    w.clarification_reason,
    w.last_changed_by,
    w.created_at,
    w.updated_at
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_workflow(uuid) from public;
revoke all on function public.office_get_applicant_workflow(uuid) from anon;
revoke all on function public.office_get_applicant_workflow(uuid) from authenticated;
grant execute on function public.office_get_applicant_workflow(uuid) to service_role;

create function public.office_get_applicant_workflow_history(
  p_applicant_id uuid
)
returns table (
  event_id uuid,
  from_status public.office_workflow_status_enum,
  to_status public.office_workflow_status_enum,
  changed_by uuid,
  reason text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    e.id as event_id,
    e.from_status,
    e.to_status,
    e.changed_by,
    e.reason,
    e.created_at
  from public.applicant_workflow_events e
  where e.applicant_id = p_applicant_id
  order by e.created_at asc;
end;
$$;

revoke all on function public.office_get_applicant_workflow_history(uuid) from public;
revoke all on function public.office_get_applicant_workflow_history(uuid) from anon;
revoke all on function public.office_get_applicant_workflow_history(uuid) from authenticated;
grant execute on function public.office_get_applicant_workflow_history(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 7) office_get_dashboard_summary — return shape changes (six per-status
--    counts collapse to four), which `create or replace` cannot express,
--    so this is drop+create. Attention-item priority ranking is
--    redesigned for the new state set:
--
--      1 = document_rejected        — unchanged: a concrete defect
--      2 = missing_info_requested   — was clarification_required (2):
--          Office is waiting on the applicant, but the ticket's
--          predecessor state kept this in the attention queue as a
--          follow-up reminder, not just a "nothing to do" state; that
--          product decision carries over unchanged.
--      3 = supplied                 — was applicant_corrected (3):
--          immediately actionable by Office (re-review what was supplied)
--      4 = new                      — was submitted (4): attention only
--          until Office makes its first move (request info or export)
--
--    export_ready is excluded from attention_items, exactly as
--    export_ready already was before this migration (a terminal,
--    already-handled state).
-- ---------------------------------------------------------------------
drop function public.office_get_dashboard_summary();

create function public.office_get_dashboard_summary()
returns table (
  count_new bigint,
  count_missing_info_requested bigint,
  count_supplied bigint,
  count_export_ready bigint,
  attention_items jsonb,
  recently_submitted jsonb,
  export_ready_applicants jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with workflow_counts as (
    select
      count(*) filter (where w.status = 'new') as c_new,
      count(*) filter (where w.status = 'missing_info_requested') as c_missing_info_requested,
      count(*) filter (where w.status = 'supplied') as c_supplied,
      count(*) filter (where w.status = 'export_ready') as c_export_ready
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    where a.status = 'submitted'
  ),
  attention_source as (
    select
      d.applicant_id,
      p.first_name,
      p.last_name,
      'document_rejected'::text as reason,
      d.rejected_at as occurred_at,
      d.document_type,
      d.rejection_reason as detail,
      1 as priority
    from public.applicant_documents d
    join public.applicants a on a.id = d.applicant_id
    join public.applicant_profiles p on p.applicant_id = d.applicant_id
    where d.status = 'rejected'
      and a.status not in ('archived', 'completed')

    union all

    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      'missing_info_requested'::text,
      w.updated_at,
      null::text,
      w.clarification_reason,
      2
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'missing_info_requested'
      and a.status = 'submitted'

    union all

    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      'supplied'::text,
      w.updated_at,
      null::text,
      null::text,
      3
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'supplied'
      and a.status = 'submitted'

    union all

    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      'new'::text,
      w.updated_at,
      null::text,
      null::text,
      4
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'new'
      and a.status = 'submitted'
  ),
  attention_ranked as (
    select
      applicant_id, first_name, last_name, reason, occurred_at, document_type, detail
    from attention_source
    order by priority asc, occurred_at desc
    limit 20
  ),
  recent_submitted as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.submitted_at,
      w.status as workflow_status
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
    order by a.submitted_at desc
    limit 10
  ),
  export_ready as (
    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      w.updated_at as export_ready_at
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'export_ready'
      and a.status = 'submitted'
    order by w.updated_at desc
  )
  select
    (select c_new from workflow_counts),
    (select c_missing_info_requested from workflow_counts),
    (select c_supplied from workflow_counts),
    (select c_export_ready from workflow_counts),
    coalesce((select jsonb_agg(row_to_json(attention_ranked)) from attention_ranked), '[]'::jsonb),
    coalesce((select jsonb_agg(row_to_json(recent_submitted)) from recent_submitted), '[]'::jsonb),
    coalesce((select jsonb_agg(row_to_json(export_ready)) from export_ready), '[]'::jsonb);
end;
$$;

revoke all on function public.office_get_dashboard_summary() from public;
revoke all on function public.office_get_dashboard_summary() from anon;
revoke all on function public.office_get_dashboard_summary() from authenticated;
grant execute on function public.office_get_dashboard_summary() to service_role;

-- ---------------------------------------------------------------------
-- 8) office_list_applicants — p_workflow_status allowlist updated to the
--    new 4 values. Signature (text, applicant_status_enum,
--    current_status_enum, integer, integer, text, text, text) and return
--    shape are unchanged, so this is `create or replace`, not drop+create
--    — everything else about this function is unchanged from
--    20260815090000.
-- ---------------------------------------------------------------------
create or replace function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc',
  p_workflow_status text default null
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
  v_search text;
  v_sort_dir text;
  v_offset integer;
  v_workflow_status public.office_workflow_status_enum;
begin
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  if p_sort_by is null or p_sort_by not in ('name', 'status', 'last_activity', 'created') then
    raise exception 'unsupported sort_by value' using errcode = 'P0004';
  end if;

  v_sort_dir := lower(coalesce(p_sort_dir, ''));
  if v_sort_dir not in ('asc', 'desc') then
    raise exception 'unsupported sort_dir value' using errcode = 'P0004';
  end if;

  if p_workflow_status is not null then
    if p_workflow_status not in ('new', 'missing_info_requested', 'supplied', 'export_ready') then
      raise exception 'unsupported workflow_status value' using errcode = 'P0004';
    end if;
    v_workflow_status := p_workflow_status::public.office_workflow_status_enum;
  end if;

  v_search := nullif(btrim(p_search), '');
  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      a.status,
      a.current_step,
      a.progress_percentage,
      p.current_status,
      a.last_activity_at,
      a.created_at,
      w.status as workflow_status
    from public.applicants a
    left join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where
      (
        (p_status is not null and a.status = p_status)
        or (p_status is null and a.status <> 'archived')
      )
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
      )
      and (p_current_status is null or p.current_status = p_current_status)
      and (v_workflow_status is null or w.status = v_workflow_status)
  ),
  counted as (
    select count(*) as row_count from filtered
  ),
  paged as (
    select *
    from filtered
    order by
      case when p_sort_by = 'name' and v_sort_dir = 'asc'
        then coalesce(last_name, '') || coalesce(first_name, '') end asc,
      case when p_sort_by = 'name' and v_sort_dir = 'desc'
        then coalesce(last_name, '') || coalesce(first_name, '') end desc,
      case when p_sort_by = 'status' and v_sort_dir = 'asc' then status end asc,
      case when p_sort_by = 'status' and v_sort_dir = 'desc' then status end desc,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'asc' then last_activity_at end asc nulls last,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'desc' then last_activity_at end desc nulls last,
      case when p_sort_by = 'created' and v_sort_dir = 'asc' then created_at end asc,
      case when p_sort_by = 'created' and v_sort_dir = 'desc' then created_at end desc,
      applicant_id asc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) from public;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) from anon;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) from authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- 9) submit_applicant_onboarding — the one-line 'submitted' -> 'new'
--    change to the workflow-start insert. Signature (uuid, boolean,
--    boolean, boolean, text) and return type (uuid) are unchanged, so
--    this is `create or replace`. Every line of business logic is
--    byte-for-byte identical to the version created by
--    20260818090000_permit_document_redesign.sql — only the two literal
--    'submitted' values in section G below become 'new'.
-- ---------------------------------------------------------------------
create or replace function public.submit_applicant_onboarding(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_privacy_notice_version text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_first_name text;
  v_last_name text;
  v_date_of_birth date;
  v_street text;
  v_house_number text;
  v_postal_code text;
  v_city text;
  v_country text;
  v_contact_phone text;
  v_nationality text;
  v_current_status public.current_status_enum;
  v_other_current_status text;
  v_preferred_employment_type public.employment_type_enum;
  v_desired_start_date date;
  v_weekly_hours numeric;
  v_employment_priority public.employment_priority_enum;
  v_account_holder text;
  v_iban text;
  v_tax_id text;
  v_insurance_type public.insurance_type_enum;
  v_insurance_status public.insurance_status_enum;
  v_provider_name text;
  v_is_eu_citizen boolean;
  v_has_active_document boolean;
  v_trimmed_privacy_notice_version text;
begin
  -- A. Applicant existence/status. Idempotent on 'submitted': return
  -- immediately, before any further check or write. 'completed'/
  -- 'archived' are rejected — only 'in_progress' may perform a first
  -- submission.
  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status = 'submitted' then
    return p_applicant_id;
  end if;

  if v_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  -- B. Applicant-profile existence, loading exactly the stored values
  -- needed for the completeness checks below. Nothing here trusts
  -- client input for what's "complete" — only the database row.
  select
    first_name, last_name, date_of_birth,
    street, house_number, postal_code, city, country, contact_phone,
    nationality,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id,
    v_insurance_type, v_insurance_status, v_provider_name,
    v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- C. Required profile completeness. Generic P0004 for every
  -- incompleteness reason; never reveals which column.
  -- preferred_employment_type/weekly_hours/employment_priority are
  -- deliberately not checked here — update_employment no longer
  -- populates them (20260806090000_remove_obsolete_employment_completeness_checks.sql).
  -- This mirrors 20260818090000's own correction of the same bug.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null
    or v_current_status is null
    or v_desired_start_date is null
    or v_account_holder is null or v_iban is null
    or v_insurance_type is null or v_insurance_status is null or v_provider_name is null
    or v_is_eu_citizen is null
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: the stored is_eu_citizen must match what nationality
  -- currently derives to. A single IS DISTINCT FROM comparison catches
  -- both an unrecognized nationality (the helper returns null here,
  -- distinct from the already-confirmed non-null v_is_eu_citizen above)
  -- and any other drift between the two columns.
  if public.derive_is_eu_citizen_from_nationality(v_nationality) is distinct from v_is_eu_citizen
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: other_current_status only required when
  -- current_status = 'other' (mirrors employment-schema.ts's
  -- superRefine exactly).
  if v_current_status = 'other'
    and (v_other_current_status is null or btrim(v_other_current_status) = '')
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- The former non-EU "both permit booleans required" check is gone —
  -- residence/work permit uploads (and their expiry dates) are now
  -- entirely optional, regardless of EU status.

  -- D. Declaration validation. information_correct and
  -- privacy_notice_acknowledged are always required.
  -- document_authenticity_confirmed is required only when at least one
  -- non-superseded uploaded document exists (uploaded, verified, or
  -- rejected — pending_upload and superseded never count).
  if p_information_correct is distinct from true
    or p_privacy_notice_acknowledged is distinct from true
  then
    raise exception 'required declarations are not confirmed'
      using errcode = 'P0004';
  end if;

  select exists (
    select 1
    from public.applicant_documents
    where applicant_id = p_applicant_id
      and status in ('uploaded', 'verified', 'rejected')
  ) into v_has_active_document;

  if v_has_active_document and p_document_authenticity_confirmed is distinct from true then
    raise exception 'document authenticity must be confirmed'
      using errcode = 'P0004';
  end if;

  -- E. Privacy version: caller-supplied, never hardcoded here.
  v_trimmed_privacy_notice_version := btrim(p_privacy_notice_version);
  if v_trimmed_privacy_notice_version = '' then
    raise exception 'privacy notice version is required'
      using errcode = 'P0004';
  end if;

  -- F. Atomic submission.
  update public.applicant_profiles
  set
    information_correct = true,
    privacy_notice_acknowledged = true,
    document_authenticity_confirmed = v_has_active_document,
    privacy_notice_version = v_trimmed_privacy_notice_version,
    declarations_confirmed_at = now()
  where applicant_id = p_applicant_id;

  update public.applicants
  set
    status = 'submitted',
    submitted_at = now(),
    last_activity_at = now(),
    current_step = greatest(current_step, 8)
  where id = p_applicant_id;

  -- G. Start the Office review workflow at exactly this write boundary.
  -- Ticket UX refinement, Change 5: the initial workflow state is now
  -- 'new' ("Neu"), not 'submitted'.
  insert into public.applicant_office_workflow (applicant_id, status)
  values (p_applicant_id, 'new')
  on conflict (applicant_id) do nothing;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, null, 'new', null, null);

  return p_applicant_id;
end;
$$;

revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from public;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from anon;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from authenticated;
grant execute on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) to service_role;
