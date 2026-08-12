-- Office dashboard operational overview (Ticket 5.13.5).
--
-- Replaces the /office placeholder with the one question the dashboard
-- exists to answer: "what should Office work on now?" — not a general
-- analytics surface. One new read-only RPC bundles everything the page
-- needs into a single round trip (same "one row, several jsonb-array
-- columns" shape office_list_applicants already established), plus one
-- small additive extension to office_list_applicants so the dashboard's
-- own KPI cards can deep-link to a genuinely filtered applicant list —
-- that list currently has no workflow-status filter at all, only the
-- applicant *technical* status one.
--
-- No table changes, no new enum, no workflow/lifecycle change — this
-- migration is entirely new RPCs reading existing tables.
--
-- Index note: no new index is added. applicant_office_workflow's counts
-- query is a single full-table aggregate (count(*) filter (where ...)),
-- and the rejected-document attention query filters
-- applicant_documents on status — neither table has a status index
-- today, and at this project's current data volume a sequential scan
-- over either is not a real cost. Add one in a future ticket if this
-- genuinely becomes a bottleneck; speculatively indexing now would be
-- exactly the "overcomplicate the SQL" this ticket was told to avoid.

-- ---------------------------------------------------------------------
-- office_get_dashboard_summary
-- ---------------------------------------------------------------------
-- Four independent pieces of data, one query, one round trip:
--
--  1. count_* — one row's worth of workflow-state counts, via
--     conditional aggregation over the *entire* applicant_office_workflow
--     table (one row per submitted applicant — see Ticket 5.13.4). Zero
--     is a normal, valid count, never coerced from a failure.
--
--  2. attention_items — up to 20 rows Office should look at, unioned
--     from four sources and explicitly prioritized (most urgent first,
--     then most recent within a priority):
--       1 = document_rejected  — a concrete defect needing resolution,
--           scoped to applicant_documents.status = 'rejected' (a
--           replaced document's status becomes 'superseded', never
--           staying 'rejected' — so this filter alone already excludes
--           superseded documents, no extra join needed) AND
--           applicants.status not in ('archived', 'completed'). Note
--           this deliberately does *not* require 'submitted': Office's
--           own document-review RPCs (Ticket 5.13.3,
--           office_reject_applicant_document) never check the
--           applicant's technical status, only the document's — Office
--           can and does review documents for a still-in_progress
--           applicant (office_list_applicants' own default filter
--           already includes them). A rejected document blocking an
--           in_progress applicant from ever reaching submission is a
--           legitimate "what should Office work on now" item, not an
--           edge case to hide — only the ticket's explicit archived/
--           completed exclusions apply here, matching the rule as
--           written rather than a narrower one this migration would
--           otherwise be inventing.
--       2 = clarification_required — always attention, per the ticket
--       3 = applicant_corrected — always attention, per the ticket;
--           immediately actionable by Office (re-review)
--       4 = submitted — attention only until in_review starts: the
--           workflow's own 'submitted' state *is* exactly "awaiting
--           first review", so no extra condition is needed beyond the
--           status filter itself
--     This priority order is a product judgment call (the ticket does
--     not dictate one beyond "rank sensibly") — reported explicitly,
--     not hidden in application code.
--
--  3. recently_submitted — the 10 most recently submitted_at applicants
--     currently at applicants.status = 'submitted' (archived/completed
--     excluded, matching the same exclusion rule as everywhere else in
--     this function), each carrying their current workflow_status
--     (nullable only in the impossible-in-practice case of a race
--     between the two reads — submit_applicant_onboarding creates the
--     workflow row atomically in the same transaction as the status
--     write, so this is defensive, not an expected null).
--
--  4. export_ready_applicants — every applicant currently at workflow
--     status = 'export_ready', ordered most-recent-first. Deliberately
--     not capped (unlike attention_items/recently_submitted): Office
--     needs to see the complete ready-to-export batch, not a preview of
--     it, ahead of Ticket 5.13.6's export feature. updated_at is used
--     as "when marked export_ready" — applicant_office_workflow's own
--     trigger sets it on every transition, and export_ready is a
--     terminal state (Ticket 5.13.4), so for any row currently in that
--     state, updated_at *is* exactly the moment it arrived there.
--
-- No parameters — this is a fixed overview, not a paginated/filterable
-- view (that's what /office/applicants is for). Callable only by
-- service_role, like every Office RPC; the Office session/authorization
-- gate (lib/office/session.ts's verifyOfficeSession(), enforced in
-- app/office/(dashboard)/layout.tsx) is what decides whether a request
-- reaches this RPC at all — it does not re-check office_users
-- membership itself, exactly mirroring every other Office RPC's trust
-- boundary.
create function public.office_get_dashboard_summary()
returns table (
  count_submitted bigint,
  count_in_review bigint,
  count_clarification_required bigint,
  count_applicant_corrected bigint,
  count_approved bigint,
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
    -- Joined to applicants and scoped to status = 'submitted' — same
    -- exclusion rule as everywhere else in this function (archived/
    -- completed applicants never count, even in the hypothetical case
    -- of a leftover workflow row). Currently a no-op in practice (no
    -- RPC has ever moved an applicant to 'archived'/'completed' after
    -- their workflow started — see Ticket 5.13.4's own inspection
    -- notes), but the rule is applied uniformly rather than assumed
    -- unreachable.
    select
      count(*) filter (where w.status = 'submitted') as c_submitted,
      count(*) filter (where w.status = 'in_review') as c_in_review,
      count(*) filter (where w.status = 'clarification_required') as c_clarification_required,
      count(*) filter (where w.status = 'applicant_corrected') as c_applicant_corrected,
      count(*) filter (where w.status = 'approved') as c_approved,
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
      'clarification_required'::text,
      w.updated_at,
      null::text,
      w.clarification_reason,
      2
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'clarification_required'
      and a.status = 'submitted'

    union all

    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      'applicant_corrected'::text,
      w.updated_at,
      null::text,
      null::text,
      3
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'applicant_corrected'
      and a.status = 'submitted'

    union all

    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      'submitted'::text,
      w.updated_at,
      null::text,
      null::text,
      4
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'submitted'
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
    (select c_submitted from workflow_counts),
    (select c_in_review from workflow_counts),
    (select c_clarification_required from workflow_counts),
    (select c_applicant_corrected from workflow_counts),
    (select c_approved from workflow_counts),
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
-- office_list_applicants — extended with an optional workflow-status
-- filter, so a dashboard KPI card can link to a genuinely filtered
-- /office/applicants view (e.g. "In Prüfung" → only workflow_status =
-- 'in_review'). Purely additive: one new nullable text parameter
-- (validated against the enum's own text representation, same P0004
-- pattern office_transition_applicant_workflow already uses, rather
-- than the enum type directly, for the same reason — an invalid enum
-- literal at the call boundary would raise an ungoverned
-- invalid_text_representation instead of this project's own error-code
-- convention), same filters, same sort options, same pagination shape
-- otherwise. See 20260814090000_office_applicant_review_workflow.sql's
-- own header comment for everything about this function that remains
-- unchanged.
--
-- Adding a new parameter changes the function's argument-type list, so
-- `create or replace` would add a second overload rather than replace
-- it in place (same trap this project's own
-- 20260807150000_remove_required_consent_given.sql already documented
-- for submit_applicant_onboarding) — the old 7-arg signature is
-- explicitly dropped first.
drop function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
);

create function public.office_list_applicants(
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
    if p_workflow_status not in (
      'submitted', 'in_review', 'clarification_required',
      'applicant_corrected', 'approved', 'export_ready'
    ) then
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
