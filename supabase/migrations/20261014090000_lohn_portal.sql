-- Lohn (payroll) portal: a third, separate authenticated area in which
-- payroll staff cross-check what Office exported to Zvoove.
--
-- Authorization model
-- -------------------
-- Lohn staff authenticate through Supabase Auth exactly like Office staff,
-- but authorization is a SEPARATE allowlist (lohn_users). Neither table
-- implies the other: an office_users row grants nothing in /lohn and a
-- lohn_users row grants nothing in /office (every office_* RPC and every
-- Office session check reads office_users only). There is no role column
-- and no inheritance.
--
-- Every lohn_* RPC takes the caller's user id (resolved server-side from
-- the verified session, never from the browser) and derives the branch
-- from lohn_users inside the database (internal_lohn_user_branch). Unlike
-- the office_* RPCs, which trust a caller-supplied p_office_branch, a Lohn
-- caller cannot pass a branch at all, and an id that is not a lohn_users
-- row fails closed with 42501. Wrong-branch and nonexistent applicants are
-- indistinguishable (P0002), as everywhere else. All functions are
-- SECURITY DEFINER with an empty search_path and executable by
-- service_role only.
--
-- State model (derived, no mutable status column)
-- -----------------------------------------------
-- The Lohn work list is the set of applicants whose Office workflow status
-- is 'exported'. Three append-only facts decide the Lohn state:
--
--   lohn_review_completions     one row per "Als erledigt markieren"
--   lohn_acknowledged_documents the exported document VERSIONS (applicant_
--                               documents.id) Lohn had seen at completion
--   applicant_zvoove_document_exports (existing) which versions reached
--                               Zvoove successfully
--
--   Exportiert  no completion yet                      (pending review)
--   Zuletzt     completed, but a successfully exported document version
--               exists that is not acknowledged        (new export after
--                                                       Lohn finished)
--   Erledigt    completed, nothing unacknowledged
--
-- Identity is the document version, not a timestamp: a retried export,
-- a re-export of the same version to another target or a repeated click
-- can never create a second review cycle, and an extra document exported
-- while the first review is still pending simply stays part of that same
-- pending Exportiert item (there is no completion for it to follow).
--
-- Nachreichung reuse
-- ------------------
-- A Lohn rejection reuses the #69 mechanism instead of duplicating it. It
-- does NOT rewrite the document: version X stays 'verified' (Office
-- verified it, it reached Zvoove) and the Lohn rejection is a separate,
-- persisted fact in lohn_document_checks. "Lohn-rejected" is then a narrow
-- predicate (internal_document_lohn_rejected) that the open-request,
-- replace/supersede, max-files, completion and Aktualisierung logic treat
-- like 'rejected', and that the export guard treats as not exportable.
-- When the applicant's replacement Y is confirmed, the existing mechanism
-- supersedes X, so X's history reads: verified, exported, Lohn-rejected,
-- superseded. The rejection inserts the same
-- applicant_document_reminders row of type
-- 'office_missing_documents_request' (unique per rejected document
-- version), which opens exactly that document type for replacement, is
-- mailed by the unchanged application code (secure hashed token, expiry,
-- safe reason) and surfaces the applicant in Office "Aktualisierung". The
-- only addition is applicant_document_reminders.source ('office'|'lohn')
-- so the actor is auditable. The replacement is verified and exported by
-- Office through the existing process.

-- =======================================================================
-- 1) lohn_users
-- =======================================================================
create table public.lohn_users (
  id uuid primary key
    references auth.users (id) on delete cascade,
  full_name text not null,
  branch public.branch_enum not null,
  created_at timestamptz not null default now()
);

alter table public.lohn_users enable row level security;

-- Same grant/policy shape as office_users: a signed-in Lohn user may read
-- only their own row (the login/session check); provisioning is
-- service_role only. No grant on any other role.
grant select (id, full_name, branch) on public.lohn_users to authenticated;
grant select (id, full_name, branch), insert (id, full_name, branch), update (id, full_name, branch)
  on public.lohn_users to service_role;

create policy "lohn users can read own row"
  on public.lohn_users
  for select
  to authenticated
  using (auth.uid() = id);

-- =======================================================================
-- 2) applicant_document_reminders.source
-- =======================================================================
alter table public.applicant_document_reminders
  add column source text not null default 'office'
    constraint applicant_document_reminders_source_check
    check (source in ('office', 'lohn'));

alter table public.applicant_document_reminders
  add constraint applicant_document_reminders_lohn_is_manual
    check (source = 'office' or reminder_type = 'office_missing_documents_request');

grant select (source) on public.applicant_document_reminders to service_role;

-- =======================================================================
-- 3) Lohn review tables (append-only audit + per-version facts)
-- =======================================================================
create table public.lohn_review_completions (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  completed_by uuid
    references auth.users (id) on delete set null,
  branch public.branch_enum not null,
  completed_at timestamptz not null default now()
);

create index idx_lohn_review_completions_applicant
  on public.lohn_review_completions (applicant_id, completed_at desc);

alter table public.lohn_review_completions enable row level security;
grant select (id, applicant_id, completed_by, branch, completed_at)
  on public.lohn_review_completions to service_role;

create table public.lohn_acknowledged_documents (
  applicant_document_id uuid primary key
    references public.applicant_documents (id) on delete cascade,
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  completion_id uuid not null
    references public.lohn_review_completions (id) on delete cascade,
  acknowledged_at timestamptz not null default now()
);

create index idx_lohn_acknowledged_documents_applicant
  on public.lohn_acknowledged_documents (applicant_id);

alter table public.lohn_acknowledged_documents enable row level security;
grant select (applicant_document_id, applicant_id, completion_id, acknowledged_at)
  on public.lohn_acknowledged_documents to service_role;

create table public.lohn_document_checks (
  applicant_document_id uuid primary key
    references public.applicant_documents (id) on delete cascade,
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  decision text not null
    check (decision in ('accepted', 'rejected')),
  rejection_reason text,
  checked_by uuid
    references auth.users (id) on delete set null,
  branch public.branch_enum not null,
  checked_at timestamptz not null default now(),
  constraint lohn_document_checks_reason_matches_decision
    check (
      (decision = 'rejected' and rejection_reason is not null and btrim(rejection_reason) <> '')
      or (decision = 'accepted' and rejection_reason is null)
    )
);

create index idx_lohn_document_checks_applicant
  on public.lohn_document_checks (applicant_id);

alter table public.lohn_document_checks enable row level security;
grant select (applicant_document_id, applicant_id, decision, rejection_reason, checked_by, branch, checked_at)
  on public.lohn_document_checks to service_role;

-- =======================================================================
-- 4) Internal helpers (no grants at all: callable only from the other
--    SECURITY DEFINER functions below, which run as the owner)
-- =======================================================================
create function public.internal_lohn_user_branch(p_lohn_user_id uuid)
returns public.branch_enum
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
begin
  if p_lohn_user_id is null then
    raise exception 'lohn user is required' using errcode = '42501';
  end if;

  select u.branch into v_branch
  from public.lohn_users u
  where u.id = p_lohn_user_id;

  if not found then
    raise exception 'not a lohn user' using errcode = '42501';
  end if;

  return v_branch;
end;
$$;

revoke all on function public.internal_lohn_user_branch(uuid) from public;
revoke all on function public.internal_lohn_user_branch(uuid) from anon;
revoke all on function public.internal_lohn_user_branch(uuid) from authenticated;
revoke all on function public.internal_lohn_user_branch(uuid) from service_role;


-- True when Lohn has rejected this exact document version. The only
-- definition of "Lohn-rejected"; everything below that must treat such a
-- version like a rejected one asks this function.
create function public.internal_document_lohn_rejected(p_document_id uuid)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select exists (
    select 1 from public.lohn_document_checks ck
    where ck.applicant_document_id = p_document_id
      and ck.decision = 'rejected'
  );
$$;

revoke all on function public.internal_document_lohn_rejected(uuid) from public;
revoke all on function public.internal_document_lohn_rejected(uuid) from anon;
revoke all on function public.internal_document_lohn_rejected(uuid) from authenticated;
revoke all on function public.internal_document_lohn_rejected(uuid) from service_role;

-- The single definition of the derived Lohn state, for one branch.
create function public.internal_lohn_review_states(p_branch public.branch_enum)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  state text,
  exported_at timestamptz,
  last_completed_at timestamptz,
  last_document_export_at timestamptz,
  new_document_count integer,
  activity_at timestamptz
)
language sql
security definer
set search_path = ''
stable
as $$
  select
    a.id,
    p.first_name,
    p.last_name,
    case
      when lc.completed_at is null then 'exported'
      when coalesce(u.new_count, 0) > 0 then 'recent'
      else 'completed'
    end as state,
    coalesce(ex.exported_at, w.updated_at) as exported_at,
    lc.completed_at,
    u.last_export_at,
    coalesce(u.new_count, 0)::integer,
    case
      when lc.completed_at is null then coalesce(ex.exported_at, w.updated_at)
      when coalesce(u.new_count, 0) > 0 then u.last_export_at
      else lc.completed_at
    end as activity_at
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
      and not public.is_retired_document_type(d.document_type)
      and not public.internal_document_lohn_rejected(d.id)
      and not exists (
        select 1 from public.lohn_acknowledged_documents ack
        where ack.applicant_document_id = de.applicant_document_id
      )
  ) u on true
  where p.branch = p_branch
    and a.status <> 'archived';
$$;

revoke all on function public.internal_lohn_review_states(public.branch_enum) from public;
revoke all on function public.internal_lohn_review_states(public.branch_enum) from anon;
revoke all on function public.internal_lohn_review_states(public.branch_enum) from authenticated;
revoke all on function public.internal_lohn_review_states(public.branch_enum) from service_role;

-- =======================================================================
-- 5) lohn_get_review_counts
-- =======================================================================
create function public.lohn_get_review_counts(p_lohn_user_id uuid)
returns table (
  exported_count bigint,
  recent_count bigint,
  completed_count bigint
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
    count(*) filter (where s.state = 'completed')
  from public.internal_lohn_review_states(v_branch) s;
end;
$$;

revoke all on function public.lohn_get_review_counts(uuid) from public;
revoke all on function public.lohn_get_review_counts(uuid) from anon;
revoke all on function public.lohn_get_review_counts(uuid) from authenticated;
grant execute on function public.lohn_get_review_counts(uuid) to service_role;

-- =======================================================================
-- 6) lohn_list_reviews
-- =======================================================================
create function public.lohn_list_reviews(
  p_lohn_user_id uuid,
  p_state text,
  p_page integer default 1,
  p_page_size integer default 25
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

  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select s.*
    from public.internal_lohn_review_states(v_branch) s
    where s.state = p_state
  ),
  paged as (
    select
      f.applicant_id,
      f.first_name,
      f.last_name,
      f.state,
      f.exported_at,
      f.last_completed_at,
      f.last_document_export_at,
      f.new_document_count,
      f.activity_at
    from filtered f
    order by f.activity_at desc nulls last, f.applicant_id
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb),
    (select count(*) from filtered);
end;
$$;

revoke all on function public.lohn_list_reviews(uuid, text, integer, integer) from public;
revoke all on function public.lohn_list_reviews(uuid, text, integer, integer) from anon;
revoke all on function public.lohn_list_reviews(uuid, text, integer, integer) from authenticated;
grant execute on function public.lohn_list_reviews(uuid, text, integer, integer) to service_role;

-- =======================================================================
-- 7) lohn_get_applicant_review
-- =======================================================================
-- One row, or P0002 when the applicant is missing, in another branch, or
-- not a Lohn work item (workflow status not 'exported').
create function public.lohn_get_applicant_review(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  email text,
  personalnummer text,
  zvoove_resource_type text,
  state text,
  exported_at timestamptz,
  last_completed_at timestamptz,
  last_completed_by_name text,
  new_document_count integer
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
    s.applicant_id,
    s.first_name,
    s.last_name,
    a.email,
    (select l.personalnummer from public.zvoove_links l
       where l.applicant_id = s.applicant_id),
    (select l.resource_type from public.zvoove_links l
       where l.applicant_id = s.applicant_id),
    s.state,
    s.exported_at,
    s.last_completed_at,
    (select cu.full_name
       from public.lohn_review_completions c
       left join public.lohn_users cu on cu.id = c.completed_by
       where c.applicant_id = s.applicant_id
       order by c.completed_at desc, c.id desc limit 1),
    s.new_document_count
  from public.internal_lohn_review_states(v_branch) s
  join public.applicants a on a.id = s.applicant_id
  where s.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.lohn_get_applicant_review(uuid, uuid) from public;
revoke all on function public.lohn_get_applicant_review(uuid, uuid) from anon;
revoke all on function public.lohn_get_applicant_review(uuid, uuid) from authenticated;
grant execute on function public.lohn_get_applicant_review(uuid, uuid) to service_role;

-- =======================================================================
-- 8) lohn_get_review_documents
-- =======================================================================
-- Every document version of the applicant that matters for the
-- cross-check: current (non-superseded, non-pending) versions, plus
-- superseded versions that reached Zvoove (their Zvoove file id is what
-- Lohn needs to find and remove the old file in PDL).
create function public.lohn_get_review_documents(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  document_id uuid,
  requirement_id uuid,
  document_type text,
  status public.document_status_enum,
  is_current boolean,
  original_filename text,
  uploaded_at timestamptz,
  verified_at timestamptz,
  rejection_reason text,
  exported_at timestamptz,
  zvoove_contact_id integer,
  zvoove_contact_db_id integer,
  is_acknowledged boolean,
  lohn_decision text,
  lohn_decision_reason text,
  lohn_decision_at timestamptz,
  lohn_decision_by_name text,
  notification_unsent boolean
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

  if not exists (
    select 1 from public.internal_lohn_review_states(v_branch) s
    where s.applicant_id = p_applicant_id
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    d.id,
    d.requirement_id,
    d.document_type,
    d.status,
    (d.status <> 'superseded'),
    d.original_filename,
    d.uploaded_at,
    d.verified_at,
    d.rejection_reason,
    ex.resolved_at,
    ex.zvoove_contact_id,
    ex.zvoove_contact_db_id,
    exists (
      select 1 from public.lohn_acknowledged_documents ack
      where ack.applicant_document_id = d.id
    ),
    ck.decision,
    ck.rejection_reason,
    ck.checked_at,
    cku.full_name,
    coalesce(rq.unsent, false)
  from public.applicant_documents d
  left join lateral (
    select de.resolved_at, de.zvoove_contact_id, de.zvoove_contact_db_id
    from public.applicant_zvoove_document_exports de
    where de.applicant_document_id = d.id and de.status = 'success'
    order by de.resolved_at desc, de.id desc
    limit 1
  ) ex on true
  left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
  left join public.lohn_users cku on cku.id = ck.checked_by
  left join lateral (
    select (r.status = 'failed'
            or (r.status = 'claimed' and r.last_attempt_at < now() - interval '30 minutes')) as unsent
    from public.applicant_document_reminders r
    where r.rejected_document_id = d.id
    limit 1
  ) rq on ck.decision = 'rejected' and d.status <> 'superseded'
  where d.applicant_id = p_applicant_id
    and d.status in ('uploaded', 'verified', 'rejected', 'superseded')
    and not public.is_retired_document_type(d.document_type)
    and (d.status <> 'superseded' or ex.resolved_at is not null)
  order by d.document_type, d.uploaded_at, d.id;
end;
$$;

revoke all on function public.lohn_get_review_documents(uuid, uuid) from public;
revoke all on function public.lohn_get_review_documents(uuid, uuid) from anon;
revoke all on function public.lohn_get_review_documents(uuid, uuid) from authenticated;
grant execute on function public.lohn_get_review_documents(uuid, uuid) to service_role;

-- =======================================================================
-- 9) lohn_complete_applicant_review
-- =======================================================================
-- Marks the review "erledigt". The caller passes the document versions
-- Lohn actually had on screen; only exported, active versions of THIS
-- applicant among them are acknowledged. A version exported after the
-- page was loaded is therefore never silently swallowed — it leaves the
-- applicant in Zuletzt.
--
-- Idempotent and serialized: the workflow row is locked, so concurrent
-- Lohn users (or a double click) queue up, and the second call finds
-- nothing new to acknowledge and returns the existing completion with
-- changed = false instead of writing another audit row.
create function public.lohn_complete_applicant_review(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_acknowledged_document_ids uuid[] default '{}'
)
returns table (
  completion_id uuid,
  changed boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_workflow public.office_workflow_status_enum;
  v_latest uuid;
  v_new_ids uuid[];
  v_new_completion uuid;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  select w.status into v_workflow
  from public.applicant_office_workflow w
  join public.applicants a on a.id = w.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  where w.applicant_id = p_applicant_id
    and p.branch = v_branch
    and a.status <> 'archived'
  for update of w;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_workflow <> 'exported' then
    raise exception 'applicant is not awaiting Lohn review' using errcode = 'P0003';
  end if;

  select c.id into v_latest
  from public.lohn_review_completions c
  where c.applicant_id = p_applicant_id
  order by c.completed_at desc, c.id desc
  limit 1;

  select coalesce(array_agg(distinct de.applicant_document_id), '{}')
    into v_new_ids
  from public.applicant_zvoove_document_exports de
  join public.applicant_documents d on d.id = de.applicant_document_id
  where d.applicant_id = p_applicant_id
    and de.status = 'success'
    and not public.is_retired_document_type(d.document_type)
    and de.applicant_document_id = any (coalesce(p_acknowledged_document_ids, '{}'))
    and not exists (
      select 1 from public.lohn_acknowledged_documents ack
      where ack.applicant_document_id = de.applicant_document_id
    );

  if v_latest is not null and coalesce(array_length(v_new_ids, 1), 0) = 0 then
    completion_id := v_latest;
    changed := false;
    return next;
    return;
  end if;

  insert into public.lohn_review_completions (applicant_id, completed_by, branch)
  values (p_applicant_id, p_lohn_user_id, v_branch)
  returning id into v_new_completion;

  insert into public.lohn_acknowledged_documents (applicant_document_id, applicant_id, completion_id)
  select unnest(v_new_ids), p_applicant_id, v_new_completion
  on conflict (applicant_document_id) do nothing;

  completion_id := v_new_completion;
  changed := true;
  return next;
end;
$$;

revoke all on function public.lohn_complete_applicant_review(uuid, uuid, uuid[]) from public;
revoke all on function public.lohn_complete_applicant_review(uuid, uuid, uuid[]) from anon;
revoke all on function public.lohn_complete_applicant_review(uuid, uuid, uuid[]) from authenticated;
grant execute on function public.lohn_complete_applicant_review(uuid, uuid, uuid[]) to service_role;

-- =======================================================================
-- 10) lohn_check_document — Lohn accepts an exported document
-- =======================================================================
-- Records Lohn's own decision; deliberately does not touch
-- applicant_documents.status (Office's verification stays Office's).
-- Idempotent: accepting twice is a no-op.
create function public.lohn_check_document(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_status public.document_status_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  select d.status into v_status
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  join public.applicant_office_workflow w on w.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = v_branch
    and w.status = 'exported'
  for update of d;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'verified'
     or public.internal_document_lohn_rejected(p_document_id)
     or not exists (
       select 1 from public.applicant_zvoove_document_exports de
       where de.applicant_document_id = p_document_id and de.status = 'success'
     ) then
    raise exception 'document is not in a reviewable state' using errcode = 'P0003';
  end if;

  insert into public.lohn_document_checks (applicant_document_id, applicant_id, decision, checked_by, branch)
  values (p_document_id, p_applicant_id, 'accepted', p_lohn_user_id, v_branch)
  on conflict (applicant_document_id) do nothing;

  return p_document_id;
end;
$$;

revoke all on function public.lohn_check_document(uuid, uuid, uuid) from public;
revoke all on function public.lohn_check_document(uuid, uuid, uuid) from anon;
revoke all on function public.lohn_check_document(uuid, uuid, uuid) from authenticated;
grant execute on function public.lohn_check_document(uuid, uuid, uuid) to service_role;

-- =======================================================================
-- 11) lohn_reject_document_and_request_replacement
-- =======================================================================
-- Same contract and return shape as office_reject_document_and_request_
-- replacement (so the application reuses deliverRejectionNotification),
-- except it rejects a VERIFIED, already exported document version. The
-- rejection, the Lohn decision row and the reminder row that opens
-- Nachreichung commit in one transaction; the email is sent afterwards by
-- the unchanged application code. A repeated call for the same version
-- is a replay (unique rejected_document_id), never a second reminder.
create function public.lohn_reject_document_and_request_replacement(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_document_id uuid,
  p_rejection_reason text
)
returns table (
  reminder_id uuid,
  recipient_email text,
  document_type text,
  rejection_reason text,
  should_notify boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_status public.document_status_enum;
  v_document_type text;
  v_trimmed_reason text;
  v_stored_reason text;
  v_applicant_status public.applicant_status_enum;
  v_applicant_email text;
  v_claim_token uuid;
  v_claimed_at timestamptz;
  v_new_id uuid;
  v_claim record;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  -- Lock order: zvoove_links first, then the document. The export
  -- acquires its claim by updating this same zvoove_links row and reads
  -- the document list (and the Lohn rejections) only after holding the
  -- claim. Holding the row lock here and refusing while a live claim
  -- exists therefore orders every rejection strictly before or strictly
  -- after an export run: an export can never evaluate version X as
  -- exportable and upload it after Lohn rejected it.
  select l.export_claim_token, l.export_claimed_at
    into v_claim_token, v_claimed_at
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id
  for update;

  if found
     and v_claim_token is not null
     and v_claimed_at >= now() - public.zvoove_export_claim_staleness_threshold() then
    raise exception 'a Zvoove export is currently running for this applicant'
      using errcode = 'P0005';
  end if;

  select d.status, d.document_type
    into v_status, v_document_type
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  join public.applicant_office_workflow w on w.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = v_branch
    and w.status = 'exported'
  for update of d;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if public.internal_document_lohn_rejected(p_document_id) then
    -- Replay of Lohn's own rejection (double click, retried action):
    -- never a second reminder; re-claims the email only if it failed.
    select c.reminder_id, c.recipient_email, c.should_notify
      into v_claim
    from public.internal_reclaim_rejection_notification(p_document_id) c;

    if v_claim.reminder_id is null then
      raise exception 'document is not in a reviewable state' using errcode = 'P0003';
    end if;

    select ck.rejection_reason into v_stored_reason
    from public.lohn_document_checks ck
    where ck.applicant_document_id = p_document_id;

    reminder_id := v_claim.reminder_id;
    recipient_email := v_claim.recipient_email;
    document_type := v_document_type;
    rejection_reason := v_stored_reason;
    should_notify := v_claim.should_notify;
    return next;
    return;
  end if;

  if v_status <> 'verified'
     or not exists (
       select 1 from public.applicant_zvoove_document_exports de
       where de.applicant_document_id = p_document_id and de.status = 'success'
     ) then
    raise exception 'document is not in a reviewable state' using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required' using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long' using errcode = 'P0004';
  end if;

  -- The document row is NOT modified: Office's verification and the
  -- export evidence stay exactly as they were.
  insert into public.lohn_document_checks (
    applicant_document_id, applicant_id, decision, rejection_reason, checked_by, branch
  )
  values (p_document_id, p_applicant_id, 'rejected', v_trimmed_reason, p_lohn_user_id, v_branch)
  on conflict (applicant_document_id) do update
    set decision = 'rejected',
        rejection_reason = excluded.rejection_reason,
        checked_by = excluded.checked_by,
        branch = excluded.branch,
        checked_at = now();

  document_type := v_document_type;
  rejection_reason := v_trimmed_reason;

  select a.status, lower(btrim(a.email))
    into v_applicant_status, v_applicant_email
  from public.applicants a
  where a.id = p_applicant_id;

  if v_applicant_status in ('in_progress', 'submitted')
     and v_applicant_email is not null and v_applicant_email <> '' then
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, status, recipient_email,
      missing_document_types, rejected_document_id, source
    )
    values (
      p_applicant_id, p_lohn_user_id, 'office_missing_documents_request', 'claimed',
      v_applicant_email, array[v_document_type], p_document_id, 'lohn'
    )
    returning id into v_new_id;

    reminder_id := v_new_id;
    recipient_email := v_applicant_email;
    should_notify := true;
  else
    reminder_id := null;
    recipient_email := null;
    should_notify := false;
  end if;

  return next;
end;
$$;

revoke all on function public.lohn_reject_document_and_request_replacement(uuid, uuid, uuid, text) from public;
revoke all on function public.lohn_reject_document_and_request_replacement(uuid, uuid, uuid, text) from anon;
revoke all on function public.lohn_reject_document_and_request_replacement(uuid, uuid, uuid, text) from authenticated;
grant execute on function public.lohn_reject_document_and_request_replacement(uuid, uuid, uuid, text) to service_role;

-- =======================================================================
-- 12) lohn_retry_rejection_notification
-- =======================================================================
create function public.lohn_retry_rejection_notification(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_document_id uuid
)
returns table (
  reminder_id uuid,
  recipient_email text,
  document_type text,
  rejection_reason text,
  should_notify boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_status public.document_status_enum;
  v_document_type text;
  v_stored_reason text;
  v_claim record;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  select d.status, d.document_type, ck.rejection_reason
    into v_status, v_document_type, v_stored_reason
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  join public.lohn_document_checks ck
    on ck.applicant_document_id = d.id and ck.decision = 'rejected'
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = v_branch
  for update of d;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  -- A replaced (superseded) version no longer needs its email.
  if v_status = 'superseded' then
    raise exception 'document is not in a reviewable state' using errcode = 'P0003';
  end if;

  select c.reminder_id, c.recipient_email, c.should_notify
    into v_claim
  from public.internal_reclaim_rejection_notification(p_document_id) c;

  if v_claim.reminder_id is null then
    raise exception 'document is not in a reviewable state' using errcode = 'P0003';
  end if;

  reminder_id := v_claim.reminder_id;
  recipient_email := v_claim.recipient_email;
  document_type := v_document_type;
  rejection_reason := v_stored_reason;
  should_notify := v_claim.should_notify;
  return next;
end;
$$;

revoke all on function public.lohn_retry_rejection_notification(uuid, uuid, uuid) from public;
revoke all on function public.lohn_retry_rejection_notification(uuid, uuid, uuid) from anon;
revoke all on function public.lohn_retry_rejection_notification(uuid, uuid, uuid) from authenticated;
grant execute on function public.lohn_retry_rejection_notification(uuid, uuid, uuid) to service_role;

-- =======================================================================
-- 13) lohn_get_document_for_download
-- =======================================================================
-- Authorizes a Lohn document view: the applicant must be in the caller's
-- branch and in the Lohn work list. Returns the storage path (never sent
-- to the browser; the application mints a short-lived signed URL).
create function public.lohn_get_document_storage_path(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_document_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
  v_path text;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  select d.storage_path into v_path
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  join public.applicant_office_workflow w on w.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = v_branch
    and w.status = 'exported'
    and d.status in ('uploaded', 'verified', 'rejected', 'superseded')
    and not public.is_retired_document_type(d.document_type);

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  return v_path;
end;
$$;

revoke all on function public.lohn_get_document_storage_path(uuid, uuid, uuid) from public;
revoke all on function public.lohn_get_document_storage_path(uuid, uuid, uuid) from anon;
revoke all on function public.lohn_get_document_storage_path(uuid, uuid, uuid) from authenticated;
grant execute on function public.lohn_get_document_storage_path(uuid, uuid, uuid) to service_role;

-- =======================================================================
-- 14) Office reminder history shows the Lohn actor
-- =======================================================================
-- Unchanged signatures and result shapes (CREATE OR REPLACE); the only
-- difference from 20260908091500 is sent_by_name, which falls back to
-- "Lohn: <name>" for a reminder created by a Lohn rejection.
create or replace function public.office_get_applicant_document_reminders(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  reminder_id uuid,
  reminder_type text,
  status text,
  sent_by_name text,
  recipient_email text,
  missing_document_types text[],
  created_at timestamptz,
  sent_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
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

  return query
  select
    r.id as reminder_id,
    r.reminder_type,
    r.status,
    coalesce(u.full_name, case when lu.id is not null then 'Lohn: ' || lu.full_name end) as sent_by_name,
    r.recipient_email,
    r.missing_document_types,
    r.created_at,
    r.sent_at
  from public.applicant_document_reminders r
  left join public.office_users u on u.id = r.sent_by
  left join public.lohn_users lu on lu.id = r.sent_by and r.source = 'lohn'
  where r.applicant_id = p_applicant_id
  order by r.created_at desc, r.id desc;
end;
$$;

create or replace function public.office_list_document_reminder_history(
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
  with counted as (
    select count(*) as row_count
    from public.applicant_document_reminders r
    join public.applicant_profiles p on p.applicant_id = r.applicant_id
    where p.branch = p_office_branch
  ),
  paged as (
    select
      r.id as reminder_id,
      r.applicant_id,
      p.first_name,
      p.last_name,
      r.reminder_type,
      r.status,
      r.recipient_email,
      r.missing_document_types,
      coalesce(u.full_name, case when lu.id is not null then 'Lohn: ' || lu.full_name end) as sent_by_name,
      r.created_at,
      r.sent_at
    from public.applicant_document_reminders r
    join public.applicant_profiles p on p.applicant_id = r.applicant_id
    left join public.office_users u on u.id = r.sent_by
    left join public.lohn_users lu on lu.id = r.sent_by and r.source = 'lohn'
    where p.branch = p_office_branch
    order by r.created_at desc, r.id desc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

-- =======================================================================
-- 15) Narrow extensions of existing functions for a Lohn-rejected version
-- =======================================================================
-- Each function below is the live definition, byte-for-byte, with ONLY the
-- marked condition widened. For a document that has no Lohn rejection
-- every widened condition is exactly the old one.

create or replace function public.applicant_has_open_document_request(
  p_applicant_id uuid,
  p_requirement_id uuid
)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select exists (
    select 1
    from public.applicant_document_reminders r
    join public.applicant_document_requirements req
      on req.id = p_requirement_id
     and req.applicant_id = p_applicant_id
    where r.applicant_id = p_applicant_id
      and (
        r.reminder_type = 'office_missing_documents_request'
        or (r.reminder_type = 'automatic_reminder' and r.status = 'sent')
      )
      and req.document_type = any(r.missing_document_types)
  )
  and not exists (
    select 1
    from public.applicant_documents d
    where d.requirement_id = p_requirement_id
      and d.status = 'verified'
        and not public.internal_document_lohn_rejected(d.id) -- Lohn-rejected version does not close the request
  );
$$;

create or replace function public.applicant_open_document_request_requirement_ids(
  p_applicant_id uuid
)
returns table (
  requirement_id uuid
)
language sql
security definer
set search_path = ''
stable
as $$
  select req.id as requirement_id
  from public.applicant_document_requirements req
  where req.applicant_id = p_applicant_id
    and exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = p_applicant_id
        and req.document_type = any(r.missing_document_types)
        and (
          r.reminder_type = 'office_missing_documents_request'
          or (
            r.reminder_type = 'automatic_reminder'
            and r.status = 'sent'
            and exists (
              select 1
              from public.applicants a
              where a.id = p_applicant_id
                and a.status = 'submitted'
            )
          )
        )
    )
    and not exists (
      select 1
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'verified'
        and not public.internal_document_lohn_rejected(d.id) -- Lohn-rejected version does not close the request
    );
$$;

create or replace function public.prepare_document_upload(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_original_filename text,
  p_mime_type text,
  p_file_size bigint,
  p_replaced_document_id uuid default null
)
returns table (
  document_id uuid,
  storage_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_document_type text;
  v_max_files smallint;
  v_active_count bigint;
  v_replaced_status public.document_status_enum;
  v_document_id uuid;
  v_extension text;
  v_storage_path text;
  v_trimmed_filename text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Requirement ownership is now checked here, before the status guard
  -- (moved up from its prior position immediately after it) — the
  -- guard below needs a requirement_id already confirmed to belong to
  -- this applicant before it can be trusted in
  -- applicant_has_open_document_request. Existence/ownership semantics
  -- (P0002 when not found) are otherwise unchanged.
  select document_type, max_files into v_document_type, v_max_files
  from public.applicant_document_requirements
  where id = p_requirement_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'requirement not found for applicant'
      using errcode = 'P0002';
  end if;

  -- A retired document type never receives a new upload, whatever
  -- requirement row, applicant status, or historical office request
  -- (applicant_has_open_document_request) still references it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, p_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  v_trimmed_filename := btrim(p_original_filename);
  if v_trimmed_filename = '' or length(v_trimmed_filename) > 255 then
    raise exception 'invalid original filename'
      using errcode = 'P0004';
  end if;

  if p_file_size <= 0 or p_file_size > 10485760 then
    raise exception 'invalid file size'
      using errcode = 'P0004';
  end if;

  if p_mime_type not in ('application/pdf', 'image/jpeg', 'image/png') then
    raise exception 'unsupported mime type'
      using errcode = 'P0004';
  end if;

  if p_replaced_document_id is not null then
    select status into v_replaced_status
    from public.applicant_documents
    where id = p_replaced_document_id
      and applicant_id = p_applicant_id
      and requirement_id = p_requirement_id;

    if not found then
      raise exception 'replacement target not found for applicant and requirement'
        using errcode = 'P0002';
    end if;

    if v_replaced_status not in ('uploaded', 'rejected')
       and not (v_replaced_status = 'verified' and public.internal_document_lohn_rejected(p_replaced_document_id)) then -- Lohn-rejected
      raise exception 'replacement target cannot be replaced from its current status'
        using errcode = 'P0003';
    end if;
  end if;

  select count(*) into v_active_count
  from public.applicant_documents
  where requirement_id = p_requirement_id
    and status in ('pending_upload', 'uploaded', 'verified')
    and not (status = 'verified' and public.internal_document_lohn_rejected(id)) -- Lohn-rejected does not use a slot
    and (p_replaced_document_id is null or id <> p_replaced_document_id);

  if v_active_count >= v_max_files then
    raise exception 'maximum files reached for requirement'
      using errcode = 'P0003';
  end if;

  v_document_id := gen_random_uuid();

  v_extension := case p_mime_type
    when 'application/pdf' then 'pdf'
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
  end;

  v_storage_path := 'applicants/' || p_applicant_id::text || '/'
    || p_requirement_id::text || '/' || v_document_id::text || '.' || v_extension;

  insert into public.applicant_documents (
    id,
    applicant_id,
    requirement_id,
    document_type,
    storage_path,
    original_filename,
    mime_type,
    file_size,
    status
  )
  values (
    v_document_id,
    p_applicant_id,
    p_requirement_id,
    v_document_type,
    v_storage_path,
    v_trimmed_filename,
    p_mime_type,
    p_file_size,
    'pending_upload'
  );

  return query select v_document_id, v_storage_path;
end;
$$;

create or replace function public.confirm_document_replacement(
  p_applicant_id uuid,
  p_new_document_id uuid,
  p_replaced_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_new_status public.document_status_enum;
  v_new_requirement_id uuid;
  v_document_type text;
  v_replaced_status public.document_status_enum;
  v_replaced_requirement_id uuid;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Moved up from immediately after the status guard (unchanged
  -- otherwise) so requirement_id is available to the guard below. The
  -- replaced document's own requirement is still looked up and
  -- cross-checked afterward, unchanged.
  select status, requirement_id, document_type into v_new_status, v_new_requirement_id, v_document_type
  from public.applicant_documents
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'new document not found for applicant'
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is never uploaded, replaced, or
  -- withdrawn again, whatever stale upload authorization, open office
  -- request, or applicant status would otherwise allow it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_new_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select status, requirement_id into v_replaced_status, v_replaced_requirement_id
  from public.applicant_documents
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'replaced document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_new_requirement_id is distinct from v_replaced_requirement_id then
    raise exception 'documents belong to different requirements'
      using errcode = 'P0003';
  end if;

  if v_new_status <> 'pending_upload' then
    raise exception 'new document is not pending upload'
      using errcode = 'P0003';
  end if;

  if v_replaced_status not in ('uploaded', 'rejected')
     and not (v_replaced_status = 'verified' and public.internal_document_lohn_rejected(p_replaced_document_id)) then -- Lohn-rejected
    raise exception 'replaced document cannot be replaced from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'uploaded', uploaded_at = now()
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  return p_new_document_id;
end;
$$;

create or replace function public.supersede_document(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current_status public.document_status_enum;
  v_requirement_id uuid;
  v_document_type text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Moved up from immediately after the status guard (unchanged
  -- otherwise) so requirement_id is available to the guard below.
  select status, requirement_id, document_type into v_current_status, v_requirement_id, v_document_type
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for applicant'
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is never uploaded, replaced, or
  -- withdrawn again, whatever stale upload authorization, open office
  -- request, or applicant status would otherwise allow it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  if v_current_status not in ('pending_upload', 'uploaded', 'rejected')
     and not (v_current_status = 'verified' and public.internal_document_lohn_rejected(p_document_id)) then -- Lohn-rejected
    raise exception 'document cannot be superseded from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_document_id
    and applicant_id = p_applicant_id;

  return p_document_id;
end;
$$;

create or replace function public.get_document_completion(p_applicant_id uuid)
returns table (
  required_count bigint,
  completed_required_count bigint,
  is_complete boolean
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
    count(*) as required_count,
    count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
          and not (ad.status = 'verified' and public.internal_document_lohn_rejected(ad.id)) -- Lohn-rejected is not complete
      )
    ) as completed_required_count,
    count(*) = count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
          and not (ad.status = 'verified' and public.internal_document_lohn_rejected(ad.id)) -- Lohn-rejected is not complete
      )
    ) as is_complete
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and r.is_required = true
    -- Retired types are excluded explicitly, not merely relied upon to be
    -- is_required = false — historical apprenticeship_document and
    -- identity_document rows are is_required = true and are never
    -- re-seeded. See this migration's header comment.
    and not public.is_retired_document_type(r.document_type);
end;
$$;

create or replace function public.office_get_document_update_queue(
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  needs_review boolean,
  notification_failed boolean,
  last_activity_at timestamptz,
  documents jsonb,
  workflow_status text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with items as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      req.document_type,
      cur.status as cur_status,
      cur.uploaded_at as cur_uploaded_at,
      cur.rejected_at as cur_rejected_at,
      rq.created_at as request_at,
      rq.status as request_status,
      rq.last_attempt_at as request_attempt_at,
      pred.rejected_at as pred_rejected_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements req on req.applicant_id = a.id
    left join lateral (
      select
        case when d.status = 'verified' and ck.decision = 'rejected' then 'rejected'::public.document_status_enum
             else d.status end as status,
        d.uploaded_at,
        case when d.status = 'verified' and ck.decision = 'rejected' then ck.checked_at
             else d.rejected_at end as rejected_at
      from public.applicant_documents d
      left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
      where d.requirement_id = req.id
        and d.status in ('uploaded', 'rejected', 'verified')
      order by d.uploaded_at desc, d.created_at desc
      limit 1
    ) cur on true
    left join lateral (
      select r.created_at, r.status, r.last_attempt_at
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'office_missing_documents_request'
        and req.document_type = any(r.missing_document_types)
      order by r.created_at desc
      limit 1
    ) rq on true
    left join lateral (
      select max(d.rejected_at) as rejected_at
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'superseded'
        and d.rejected_at is not null
    ) pred on true
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and not public.is_retired_document_type(req.document_type)
      and cur.status is distinct from 'verified'
  ),
  classified as (
    select
      i.*,
      case
        when i.cur_status = 'rejected' then 'waiting'
        when i.cur_status is null and i.request_at is not null then 'waiting'
        when i.cur_status = 'uploaded'
             and (i.request_at < i.cur_uploaded_at or i.pred_rejected_at is not null)
          then 'submitted'
        else null
      end as state
    from items i
  ),
  listed as (
    select
      c.*,
      (c.state = 'waiting'
        and (c.request_status = 'failed'
             or (c.request_status = 'claimed'
                 and c.request_attempt_at < now() - interval '30 minutes'))) as failed,
      case
        when c.state = 'submitted' then c.cur_uploaded_at
        else greatest(c.cur_rejected_at, c.request_at)
      end as since
    from classified c
    where c.state is not null
  ),
  agg as (
    select
      l.applicant_id,
      l.first_name,
      l.last_name,
      bool_or(l.state = 'submitted') as needs_review,
      bool_or(l.failed) as notification_failed,
      max(l.since) as last_activity_at,
      jsonb_agg(
        jsonb_build_object(
          'document_type', l.document_type,
          'state', l.state,
          'notification_failed', l.failed,
          'since', l.since
        )
        order by (l.state = 'submitted') desc, l.since desc nulls last, l.document_type
      ) as documents
    from listed l
    group by l.applicant_id, l.first_name, l.last_name
  ),
  manual as (
    select a.id as applicant_id, p.first_name, p.last_name,
           w.status::text as status, w.updated_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and w.status in ('missing_info_requested', 'supplied')
  )
  select
    coalesce(g.applicant_id, m.applicant_id),
    coalesce(g.first_name, m.first_name),
    coalesce(g.last_name, m.last_name),
    coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false),
    coalesce(g.notification_failed, false),
    greatest(g.last_activity_at, m.updated_at),
    coalesce(g.documents, '[]'::jsonb),
    m.status
  from agg g
  full join manual m on m.applicant_id = g.applicant_id
  order by coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false) desc,
           coalesce(g.notification_failed, false) desc,
           greatest(g.last_activity_at, m.updated_at) desc nulls last,
           coalesce(g.applicant_id, m.applicant_id);
end;
$$;

