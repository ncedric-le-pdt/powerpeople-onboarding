-- Lohn workflow restructuring: "Nachreichung offen" (Hochgeladen / Noch nicht hochgeladen), Lohn-based automatic
-- archiving, no Aufbewahrung stage for normal Lohn archives, archived applicants out of the active Lohn queues.
--
-- Additive. Nothing is deleted, moved or re-staged for an existing applicant by applying this migration, no setting
-- that exists today is changed (auto_archive_enabled, lifecycle_routing_enabled, retention_handoff_enabled and
-- retention_deletion_enabled stay as they are) and no Office permission is touched: office_complete_document_requirement
-- and office_set_document_not_required remain Administrator-only.
--
-- 1  internal_lohn_work_states(branch, ids): the ONE predicate behind every active Lohn queue and counter. It is
--    internal_lohn_review_states plus (a) archived applicants (applicant_archives row) are excluded, (b) the number of
--    outstanding requirements, (c) the state 'pending' = processed by Lohn, nothing to review, requirements outstanding.
--    internal_lohn_review_states itself is NOT changed (receipt, Belehrungen and tax-id lookups still use it).
--    state: exported (never completed by Lohn) | recent (uploaded documents await Lohn review: "Hochgeladen")
--           | pending (only outstanding requirements) | completed ("Erledigt": nothing to review, nothing outstanding)
-- 2  internal_lohn_outstanding_rows: the requirements behind "Noch nicht hochgeladen". Documents come from the existing
--    internal_office_document_issue_rows (missing / requested / rejected, waivers and manual closes already applied),
--    plus information requests that still wait for the applicant. No second requirement system.
-- 3  lohn_get_review_counts / lohn_list_reviews / lohn_list_outstanding_requirements.
-- 4  Lohn actions "Nicht erforderlich" / "Erledigt" for one outstanding requirement. They write the existing waiver /
--    completion tables (so reminders, the Office queue and the lifecycle already honour them), now with actor_role
--    'lohn' and a mandatory reason. Information requests get a recorded close (resolution_kind) instead of a fake answer.
-- 5  Automatic archive: internal_applicants_due_for_auto_archive now selects exactly the Lohn "Erledigt" applicants,
--    five days (office_inactivity_archive_days) after they became eligible (internal_lohn_completed_since). The rule is
--    floored at lohn_archive_rule_effective_at (this migration's timestamp), so nobody is archived because of a clock
--    that started before this rule existed. The job body, internal_archive_applicant and the outcome path are untouched.
-- 6  Archive clock for Lohn archives: a BEFORE INSERT trigger sets inactive_since = archived_at - 5 days for sources
--    auto_export / manual. The existing routing (inactive_since + 35 days) therefore moves a Lohn archive to
--    Löschprüfung exactly 30 days after archived_at. Existing archive rows are not touched.

-- =======================================================================
-- 0) Settings
-- =======================================================================
insert into public.applicant_lifecycle_settings (key, value)
values ('lohn_archive_rule_effective_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
on conflict (key) do nothing;

-- =======================================================================
-- 1) Audit columns on the existing resolution tables
-- =======================================================================
alter table public.applicant_document_requirement_waivers add column reason text;
alter table public.applicant_document_requirement_completions add column reason text;

alter table public.applicant_document_requirement_waivers
  drop constraint applicant_document_requirement_waivers_actor_context;
alter table public.applicant_document_requirement_waivers
  add constraint applicant_document_requirement_waivers_actor_context check (
    (actor_role is null and actor_name is null and branch is null and reason is null)
    or (actor_role in ('office', 'admin')
        and actor_name is not null and btrim(actor_name) <> '' and branch is not null and reason is null)
    or (actor_role = 'lohn'
        and actor_name is not null and btrim(actor_name) <> '' and branch is not null
        and reason is not null and char_length(btrim(reason)) between 5 and 500));

alter table public.applicant_document_requirement_completions
  drop constraint applicant_document_requirement_completions_actor_context;
alter table public.applicant_document_requirement_completions
  add constraint applicant_document_requirement_completions_actor_context check (
    (actor_role is null and actor_name is null and branch is null and reason is null)
    or (actor_role in ('office', 'admin')
        and actor_name is not null and btrim(actor_name) <> '' and branch is not null and reason is null)
    or (actor_role = 'lohn'
        and actor_name is not null and btrim(actor_name) <> '' and branch is not null
        and reason is not null and char_length(btrim(reason)) between 5 and 500));

-- An information request can now also be closed by Lohn without an answer ("Nicht erforderlich" / "Erledigt").
alter table public.applicant_information_requests
  add column resolution_kind text
    constraint applicant_information_requests_resolution_kind_check check (resolution_kind in ('not_required', 'done_externally')),
  add column resolution_reason text,
  add column resolved_by_name text;

alter table public.applicant_information_requests drop constraint applicant_information_requests_resolved_needs_answer;
alter table public.applicant_information_requests
  add constraint applicant_information_requests_resolved_needs_answer
    check (resolved_at is null or answered_at is not null or resolution_kind is not null),
  add constraint applicant_information_requests_closed_without_answer
    check (resolution_kind is null
           or (answered_at is null and resolved_at is not null
               and resolution_reason is not null and char_length(btrim(resolution_reason)) between 5 and 500
               and resolved_by_name is not null));

-- The applicant's link must not accept an answer to a request that was closed without one.
create or replace function public.information_request_lookup(p_token_hash text)
returns table (
  outcome text,
  message text,
  answered_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select * into v_req from public.applicant_information_requests r where r.token_hash = p_token_hash;

  if not found then
    outcome := 'invalid';
  elsif v_req.answered_at is not null then
    outcome := 'answered';
    answered_at := v_req.answered_at;
  elsif v_req.resolution_kind is not null or v_req.token_expires_at <= now() then
    outcome := 'expired';
  else
    outcome := 'ok';
    message := v_req.message;
    expires_at := v_req.token_expires_at;
  end if;
  return next;
end;
$$;

revoke all on function public.information_request_lookup(text) from public, anon, authenticated;
grant execute on function public.information_request_lookup(text) to service_role;

create or replace function public.information_request_submit_answer(p_token_hash text, p_answer text)
returns table (
  outcome text,
  answered_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
  v_answer text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select * into v_req
  from public.applicant_information_requests r
  where r.token_hash = p_token_hash
  for update;

  if not found then
    outcome := 'invalid';
    return next;
    return;
  end if;

  if v_req.answered_at is not null then
    outcome := 'already_answered';
    answered_at := v_req.answered_at;
    return next;
    return;
  end if;

  if v_req.resolution_kind is not null or v_req.token_expires_at <= now() then
    outcome := 'expired';
    return next;
    return;
  end if;

  v_answer := regexp_replace(p_answer, '^\s+|\s+$', '', 'g');
  if v_answer is null or char_length(v_answer) not between 1 and 5000 then
    outcome := 'invalid_answer';
    return next;
    return;
  end if;

  update public.applicant_information_requests r
  set answer = v_answer, answered_at = now()
  where r.id = v_req.id
  returning r.answered_at into answered_at;

  outcome := 'submitted';
  return next;
end;
$$;

revoke all on function public.information_request_submit_answer(text, text) from public, anon, authenticated;
grant execute on function public.information_request_submit_answer(text, text) to service_role;

-- =======================================================================
-- 2) Outstanding requirements of a branch ("Noch nicht hochgeladen")
-- =======================================================================
create function public.internal_lohn_outstanding_rows(
  p_branch public.branch_enum,
  p_applicant_ids uuid[] default null
)
returns table (
  applicant_id uuid,
  kind text,
  requirement_id uuid,
  request_id uuid,
  document_type text,
  reason text,
  since timestamptz,
  notification_failed boolean,
  message text
)
language sql
stable
security definer
set search_path = ''
as $$
  select i.applicant_id, 'document'::text, i.requirement_id, null::uuid, i.document_type, i.reason,
         i.since, i.notification_failed, null::text
  from public.internal_office_document_issue_rows(p_branch, p_applicant_ids, false) i
  where i.state in ('missing', 'waiting')
  union all
  select r.applicant_id, 'information_request'::text, null::uuid, r.id, null::text, 'awaiting_applicant'::text,
         r.created_at, (r.delivery_status = 'failed'), r.message
  from public.applicant_information_requests r
  join public.applicants a on a.id = r.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  where p.branch = p_branch
    and (p_applicant_ids is null or r.applicant_id = any(p_applicant_ids))
    and r.answered_at is null
    and r.resolved_at is null
    and a.status = 'submitted'
    and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id);
$$;

revoke all on function public.internal_lohn_outstanding_rows(public.branch_enum, uuid[]) from public, anon, authenticated, service_role;

-- =======================================================================
-- 3) The active Lohn work states (one predicate for tables, counters, actions and the archive rule)
-- =======================================================================
create function public.internal_lohn_work_states(
  p_branch public.branch_enum,
  p_applicant_ids uuid[] default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  state text,
  exported_at timestamptz,
  last_completed_at timestamptz,
  last_document_export_at timestamptz,
  new_document_count integer,
  activity_at timestamptz,
  outstanding_count integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    a.id,
    p.first_name,
    p.last_name,
    case
      when lc.completed_at is null then 'exported'
      when coalesce(u.new_count, 0) > 0 then 'recent'
      when coalesce(os.n, 0) > 0 then 'pending'
      else 'completed'
    end as state,
    coalesce(ex.exported_at, w.updated_at) as exported_at,
    lc.completed_at,
    u.last_export_at,
    coalesce(u.new_count, 0)::integer,
    case
      when lc.completed_at is null then coalesce(ex.exported_at, w.updated_at)
      when coalesce(u.new_count, 0) > 0 then u.last_export_at
      when coalesce(os.n, 0) > 0 then os.latest_since
      else lc.completed_at
    end as activity_at,
    coalesce(os.n, 0)::integer
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  join public.applicant_office_workflow w
    on w.applicant_id = a.id and w.status = 'exported'
  left join lateral (
    select max(c.completed_at) as completed_at
    from public.lohn_review_completions c
    where c.applicant_id = a.id
  ) lc on true
  left join lateral (
    select max(att.resolved_at) as exported_at
    from public.applicant_zvoove_export_attempts att
    where att.applicant_id = a.id
      and att.scope = 'full'
      and att.status in ('success', 'already_current', 'partial_success')
  ) ex on true
  left join lateral (
    select
      count(distinct de.applicant_document_id) as new_count,
      max(de.resolved_at) as last_export_at
    from public.applicant_zvoove_document_exports de
    join public.applicant_documents d on d.id = de.applicant_document_id
    where d.applicant_id = a.id
      and de.status = 'success'
      and d.status = 'verified'
      and not public.is_retired_document_type(d.document_type)
      and not public.internal_document_lohn_rejected(d.id)
      and not exists (
        select 1 from public.lohn_acknowledged_documents ack
        where ack.applicant_document_id = de.applicant_document_id
      )
  ) u on true
  left join (
    select o.applicant_id, count(*) as n, max(o.since) as latest_since
    from public.internal_lohn_outstanding_rows(p_branch, p_applicant_ids) o
    group by o.applicant_id
  ) os on os.applicant_id = a.id
  where p.branch = p_branch
    and a.status <> 'archived'
    and (p_applicant_ids is null or a.id = any(p_applicant_ids))
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id);
$$;

revoke all on function public.internal_lohn_work_states(public.branch_enum, uuid[]) from public, anon, authenticated, service_role;

-- =======================================================================
-- 4) Counters and lists
-- =======================================================================
drop function public.lohn_get_review_counts(uuid);
create function public.lohn_get_review_counts(p_lohn_user_id uuid)
returns table (
  exported_count bigint,
  recent_count bigint,
  completed_count bigint,
  pending_count bigint,
  nachreichung_count bigint,
  outstanding_item_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  return query
  select
    count(*) filter (where s.state = 'exported'),
    count(*) filter (where s.state = 'recent'),
    count(*) filter (where s.state = 'completed'),
    count(*) filter (where s.state = 'pending'),
    -- distinct applicants with relevant open work: one row per applicant, so an applicant who is in both
    -- sections is counted once
    count(*) filter (where s.state in ('recent', 'pending')),
    coalesce(sum(s.outstanding_count) filter (where s.state <> 'exported'), 0)::bigint
  from public.internal_lohn_work_states(v_branch) s;
end;
$$;

revoke all on function public.lohn_get_review_counts(uuid) from public, anon, authenticated;
grant execute on function public.lohn_get_review_counts(uuid) to service_role;

drop function public.lohn_list_reviews(uuid, text, integer, integer, text);
create function public.lohn_list_reviews(
  p_lohn_user_id uuid,
  p_state text,
  p_page integer default 1,
  p_page_size integer default 25,
  p_search text default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
  v_offset integer;
  v_search text := nullif(btrim(p_search), '');
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_state is null or p_state not in ('exported', 'recent', 'completed') then
    raise exception 'unsupported state value' using errcode = 'P0004';
  end if;
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;
  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;
  if v_search is not null and length(v_search) > 100 then
    raise exception 'search too long' using errcode = 'P0004';
  end if;
  if v_search is not null then
    v_search := replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_');
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select s.*,
      (select l.personalnummer from public.zvoove_links l where l.applicant_id = s.applicant_id order by l.created_at desc limit 1) as personalnummer
    from public.internal_lohn_work_states(v_branch) s
    where s.state = p_state
      and public.internal_lohn_search_match(s.applicant_id, s.first_name, s.last_name, v_search)
  ),
  paged as (
    select
      f.applicant_id,
      f.first_name,
      f.last_name,
      f.personalnummer,
      f.state,
      f.exported_at,
      f.last_completed_at,
      f.last_document_export_at,
      f.new_document_count,
      f.activity_at,
      f.outstanding_count
    from filtered f
    order by f.activity_at desc nulls last, f.applicant_id
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged) order by paged.activity_at desc nulls last, paged.applicant_id) from paged), '[]'::jsonb),
    (select count(*) from filtered);
end;
$$;

revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from public, anon, authenticated;
grant execute on function public.lohn_list_reviews(uuid, text, integer, integer, text) to service_role;

-- "Noch nicht hochgeladen": one row per outstanding requirement of an applicant already processed by Lohn,
-- newest request first. total_count = requirements, applicant_count = distinct applicants behind them.
create function public.lohn_list_outstanding_requirements(
  p_lohn_user_id uuid,
  p_page integer default 1,
  p_page_size integer default 25,
  p_search text default null
)
returns table (
  items jsonb,
  total_count bigint,
  applicant_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
  v_search text := nullif(btrim(p_search), '');
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;
  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;
  if v_search is not null and length(v_search) > 100 then
    raise exception 'search too long' using errcode = 'P0004';
  end if;
  if v_search is not null then
    v_search := replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_');
  end if;

  return query
  with processed as (
    select s.applicant_id, s.first_name, s.last_name
    from public.internal_lohn_work_states(v_branch) s
    where s.state <> 'exported'
      and s.outstanding_count > 0
      and public.internal_lohn_search_match(s.applicant_id, s.first_name, s.last_name, v_search)
  ),
  filtered as (
    select
      pr.applicant_id,
      pr.first_name,
      pr.last_name,
      (select l.personalnummer from public.zvoove_links l where l.applicant_id = pr.applicant_id order by l.created_at desc limit 1) as personalnummer,
      o.kind,
      o.requirement_id,
      o.request_id,
      o.document_type,
      o.reason,
      o.since,
      o.notification_failed,
      o.message
    from processed pr
    join public.internal_lohn_outstanding_rows(v_branch) o on o.applicant_id = pr.applicant_id
  ),
  paged as (
    select f.*
    from filtered f
    order by f.since desc nulls last, f.applicant_id, coalesce(f.requirement_id, f.request_id)
    limit p_page_size
    offset (p_page - 1) * p_page_size
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged) order by paged.since desc nulls last, paged.applicant_id, coalesce(paged.requirement_id, paged.request_id)) from paged), '[]'::jsonb),
    (select count(*) from filtered),
    (select count(distinct f.applicant_id) from filtered f);
end;
$$;

revoke all on function public.lohn_list_outstanding_requirements(uuid, integer, integer, text) from public, anon, authenticated;
grant execute on function public.lohn_list_outstanding_requirements(uuid, integer, integer, text) to service_role;

-- =======================================================================
-- 5) Lohn actions on one outstanding requirement
-- =======================================================================
-- p_resolution: 'not_required' (waiver) | 'done_externally' (manual completion). p_reason: 5-500 characters.
-- outcome: marked | already_marked | completed | already_completed
-- Errors: 42501 not a Lohn user; P0002 requirement / applicant not found in the caller's branch or not a Lohn
-- work item; P0003 not an outstanding requirement (nothing is written); P0004 invalid input.
-- Nothing is fabricated: no document row, no export attempt, no Zvoove state is written.
create function public.lohn_resolve_outstanding_requirement(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_resolution text,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_name text;
  v_reason text := btrim(p_reason);
  v_rows integer;
begin
  if p_lohn_user_id is null or p_applicant_id is null or p_requirement_id is null then
    raise exception 'lohn user, applicant and requirement are required' using errcode = 'P0004';
  end if;
  if p_resolution is null or p_resolution not in ('not_required', 'done_externally') then
    raise exception 'unsupported resolution' using errcode = 'P0004';
  end if;
  if v_reason is null or char_length(v_reason) not between 5 and 500 then
    raise exception 'a reason of 5-500 characters is required' using errcode = 'P0004', hint = 'reason';
  end if;

  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);
  select u.full_name into v_name from public.lohn_users u where u.id = p_lohn_user_id for share;

  -- Serializes concurrent actions on the same requirement; scoped to the caller's branch.
  perform 1
  from public.applicant_document_requirements r
  join public.applicants a on a.id = r.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  where r.id = p_requirement_id
    and r.applicant_id = p_applicant_id
    and p.branch = v_branch
  for update of r;
  if not found then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  -- An applicant Lohn has processed and that is still an active Lohn work item.
  if not exists (
    select 1 from public.internal_lohn_work_states(v_branch, array[p_applicant_id]) s where s.state <> 'exported'
  ) then
    raise exception 'applicant is not a processed Lohn work item' using errcode = 'P0002';
  end if;

  if p_resolution = 'not_required' and exists (
    select 1 from public.applicant_document_requirement_waivers w where w.requirement_id = p_requirement_id
  ) then
    outcome := 'already_marked';
    return next;
    return;
  end if;
  if p_resolution = 'done_externally' and public.internal_requirement_manually_closed(p_requirement_id) then
    outcome := 'already_completed';
    return next;
    return;
  end if;

  if not exists (
    select 1 from public.internal_lohn_outstanding_rows(v_branch, array[p_applicant_id]) o
    where o.requirement_id = p_requirement_id
  ) then
    raise exception 'requirement is not outstanding' using errcode = 'P0003';
  end if;

  if p_resolution = 'not_required' then
    insert into public.applicant_document_requirement_waivers
      (requirement_id, applicant_id, waived_by, actor_role, actor_name, branch, reason)
    values (p_requirement_id, p_applicant_id, p_lohn_user_id, 'lohn', v_name, v_branch, v_reason)
    on conflict (requirement_id) do nothing;
    get diagnostics v_rows = row_count;
    outcome := case when v_rows > 0 then 'marked' else 'already_marked' end;
  else
    insert into public.applicant_document_requirement_completions
      (requirement_id, applicant_id, completed_by, actor_role, actor_name, branch, reason)
    values (p_requirement_id, p_applicant_id, p_lohn_user_id, 'lohn', v_name, v_branch, v_reason);
    outcome := 'completed';
  end if;
  return next;
end;
$$;

revoke all on function public.lohn_resolve_outstanding_requirement(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.lohn_resolve_outstanding_requirement(uuid, uuid, uuid, text, text) to service_role;

-- Same for an information request that still waits for the applicant's answer. outcome: closed | already_closed.
-- An answered request is Office work (office_resolve_information_request) and is refused here (P0003).
create function public.lohn_close_information_request(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_request_id uuid,
  p_resolution text,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_name text;
  v_reason text := btrim(p_reason);
  v_req public.applicant_information_requests%rowtype;
begin
  if p_lohn_user_id is null or p_applicant_id is null or p_request_id is null then
    raise exception 'lohn user, applicant and request are required' using errcode = 'P0004';
  end if;
  if p_resolution is null or p_resolution not in ('not_required', 'done_externally') then
    raise exception 'unsupported resolution' using errcode = 'P0004';
  end if;
  if v_reason is null or char_length(v_reason) not between 5 and 500 then
    raise exception 'a reason of 5-500 characters is required' using errcode = 'P0004', hint = 'reason';
  end if;

  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);
  select u.full_name into v_name from public.lohn_users u where u.id = p_lohn_user_id for share;

  select r.* into v_req
  from public.applicant_information_requests r
  join public.applicant_profiles p on p.applicant_id = r.applicant_id
  where r.id = p_request_id and r.applicant_id = p_applicant_id and p.branch = v_branch
  for update of r;
  if not found then
    raise exception 'information request not found' using errcode = 'P0002';
  end if;

  if not exists (
    select 1 from public.internal_lohn_work_states(v_branch, array[p_applicant_id]) s where s.state <> 'exported'
  ) then
    raise exception 'applicant is not a processed Lohn work item' using errcode = 'P0002';
  end if;

  if v_req.resolved_at is not null then
    outcome := 'already_closed';
    return next;
    return;
  end if;
  if v_req.answered_at is not null then
    raise exception 'information request is answered; Office resolves it' using errcode = 'P0003';
  end if;

  update public.applicant_information_requests r
  set resolved_at = now(), resolved_by = p_lohn_user_id, resolution_kind = p_resolution,
      resolution_reason = v_reason, resolved_by_name = v_name
  where r.id = p_request_id;

  outcome := 'closed';
  return next;
end;
$$;

revoke all on function public.lohn_close_information_request(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.lohn_close_information_request(uuid, uuid, uuid, text, text) to service_role;

-- =======================================================================
-- 6) Automatic archive: the Lohn "Erledigt" applicants, five days after they became eligible
-- =======================================================================
-- The moment an applicant became eligible for Erledigt: the latest of the Lohn completion, any later Lohn review
-- decision, any resolution of a requirement or information request, any applicant-originated activity (upload,
-- answer, restore) and the rule's effective date. Pure read.
create function public.internal_lohn_completed_since(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    (select max(c.completed_at) from public.lohn_review_completions c where c.applicant_id = p_applicant_id),
    public.internal_applicant_qualifying_activity(p_applicant_id),
    (select max(ck.checked_at)
       from public.lohn_document_checks ck
       join public.applicant_documents d on d.id = ck.applicant_document_id
      where d.applicant_id = p_applicant_id),
    (select max(k.acknowledged_at) from public.lohn_acknowledged_documents k where k.applicant_id = p_applicant_id),
    (select max(w.waived_at) from public.applicant_document_requirement_waivers w where w.applicant_id = p_applicant_id),
    (select max(q.completed_at) from public.applicant_document_requirement_completions q where q.applicant_id = p_applicant_id),
    (select max(r.resolved_at) from public.applicant_information_requests r where r.applicant_id = p_applicant_id),
    (select max(r.answered_at) from public.applicant_information_requests r where r.applicant_id = p_applicant_id),
    (select s.value::timestamptz from public.applicant_lifecycle_settings s where s.key = 'lohn_archive_rule_effective_at')
  );
$$;

revoke all on function public.internal_lohn_completed_since(uuid) from public, anon, authenticated, service_role;

create or replace function public.internal_applicants_due_for_auto_archive(
  p_now timestamptz,
  p_days integer,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, export_completed_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select a.id, x.completed_at
  from (select b from unnest(enum_range(null::public.branch_enum)) b) br
  cross join lateral public.internal_lohn_work_states(br.b, p_applicant_ids) ls
  join public.applicants a on a.id = ls.applicant_id
  cross join lateral (
    select max(t.resolved_at) as completed_at
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id
      and t.status in ('success', 'already_current')
      and t.resolved_at is not null
  ) x
  where ls.state = 'completed'
    and x.completed_at is not null
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
    and public.internal_applicant_export_currency(a.id) = 'current'
    and not coalesce((select e.in_flight from public.internal_applicant_export_state(a.id) e), false)
    and not public.internal_applicant_has_open_office_work(a.id)
    and public.internal_lohn_completed_since(a.id) + make_interval(hours => p_days * 24) <= p_now
    and coalesce(public.internal_applicant_reminder2_hold_until(a.id) <= p_now, true)
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

-- =======================================================================
-- 7) Lohn archives: the 30 days of Archiv count from the archive timestamp
-- =======================================================================
create function public.trg_lohn_archive_clock()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.source in ('auto_export', 'manual') then
    new.inactive_since := new.archived_at - make_interval(days => public.internal_lifecycle_archive_days());
  end if;
  return new;
end;
$$;

revoke all on function public.trg_lohn_archive_clock() from public, anon, authenticated, service_role;

create trigger trg_lohn_archive_clock
  before insert on public.applicant_archives
  for each row execute function public.trg_lohn_archive_clock();

-- =======================================================================
-- 8) The dry-run preview reports the same selection as the job
-- =======================================================================
-- internal_office_lifecycle_preview counted "eligible" with the previous rule. It now asks the job's own selection
-- (internal_applicants_due_for_auto_archive) after the existing buckets and reports the rest as excluded_not_due_lohn_rule.
create or replace function public.internal_office_lifecycle_preview(
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer;
  v_ret_days integer;
  v_result jsonb;
begin
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'office_inactivity_archive_days'), 5) into v_days;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30) into v_ret_days;

  with exported as (
    select a.id as applicant_id,
           (select max(t.resolved_at) from public.applicant_zvoove_export_attempts t
             where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null) as completed_at
    from public.applicants a
    where p_applicant_ids is null or a.id = any(p_applicant_ids)
  ),
  ex as (
    select e.applicant_id, e.completed_at,
           exists (select 1 from public.applicant_archives ar where ar.applicant_id = e.applicant_id) as archived,
           public.internal_applicant_qualifying_activity(e.applicant_id) as last_activity,
           coalesce((select s.in_flight from public.internal_applicant_export_state(e.applicant_id) s), false) as in_flight,
           public.internal_applicant_export_currency(e.applicant_id) as currency
    from exported e
    where e.completed_at is not null
  ),
  classified as (
    select ex.*,
      case
        when ex.archived then 'already_archived'
        when ex.in_flight then 'export_in_flight'
        when ex.currency <> 'current' then 'export_not_current'
        when coalesce(ex.last_activity, ex.completed_at) + make_interval(days => v_days) > p_now then 'recent_activity'
        -- the Lohn rule: not completed by Lohn, open requirements / requests / documents awaiting review, completion
        -- younger than five days, effective-date floor, Reminder 2 hold: exactly what the job's selection decides
        when not exists (
          select 1 from public.internal_applicants_due_for_auto_archive(p_now, v_days, array[ex.applicant_id])
        ) then 'not_due'
        else 'eligible'
      end as bucket
    from ex
  ),
  issues as (
    select distinct i.applicant_id
    from (select b from unnest(enum_range(null::public.branch_enum)) b) br
    cross join lateral public.internal_office_document_issue_rows(br.b, p_applicant_ids, true) i
  )
  select jsonb_build_object(
    'inactivity_days', v_days,
    'exported', (select count(*) from classified),
    'eligible', (select count(*) from classified where bucket = 'eligible'),
    'already_archived', (select count(*) from classified where bucket = 'already_archived'),
    'excluded_recent_activity', (select count(*) from classified where bucket = 'recent_activity'),
    'excluded_export_in_flight', (select count(*) from classified where bucket = 'export_in_flight'),
    'excluded_export_not_current', (select count(*) from classified where bucket = 'export_not_current'),
    'excluded_not_due_lohn_rule', (select count(*) from classified where bucket = 'not_due'),
    'with_unresolved_document_issues', (select count(*) from classified c where c.applicant_id in (select applicant_id from issues)),
    'eligible_with_unresolved_document_issues',
      (select count(*) from classified c where c.bucket = 'eligible' and c.applicant_id in (select applicant_id from issues)),
    'retention_days', v_ret_days,
    'would_enter_retention_handoff', (
      select count(*) from public.applicant_archives ar
      where (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
        and ar.archived_at + make_interval(days => v_ret_days) <= p_now),
    'archived_total', (
      select count(*) from public.applicant_archives ar where p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) to service_role;
