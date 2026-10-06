-- T5: the authoritative Lohn completion gate.
--
-- Business rule (final): Lohn may complete the current review cycle when no
-- member of the authoritative review set is 'unchecked'. The set is
-- internal_lohn_review_document_set (T1): current, Office-verified,
-- successfully exported versions. A member is satisfied when it is
-- accepted, Lohn-rejected or grandfathered; only 'unchecked' blocks.
-- Nothing else blocks: zero documents (empty set), a Lohn-rejected version,
-- and a replacement that is missing / requested / unverified / pending /
-- not exported are all NOT blockers. A replacement that later becomes
-- verified and successfully exported is a new member of the set and is
-- therefore a new unchecked item (accepting OR rejecting it satisfies it).
--
-- Two objects change, both by create or replace with unchanged signatures,
-- return types, SECURITY DEFINER, search_path = '' and privileges:
--
--   lohn_complete_applicant_review
--       Gains the gate. It runs after the existing authorization, the
--       workflow-row lock and the P0003 eligibility check, and BEFORE the
--       idempotent "nothing new to acknowledge" shortcut, so a repeated
--       completion of an applicant that currently has unchecked work is
--       refused as well. The set is read at mutation time under the
--       workflow lock; the client-supplied acknowledged ids only decide
--       which exported versions are acknowledged, never whether the gate
--       passes. A refusal raises the NEW errcode P0007 with
--       hint 'unchecked_documents' (P0003 stays "not reviewable / not
--       awaiting review"). The acknowledgement semantics, the completion
--       audit row and the changed = false idempotency are unchanged.
--
--   internal_lohn_review_states
--       The new_count / last_export_at / state computation described "new
--       review work" as any successfully exported, unacknowledged,
--       non-rejected version, with no status condition. A version that was
--       exported and then superseded before Lohn completed is not in the
--       review set (and can never be checked), yet it produced a phantom
--       Zuletzt / new-document count. The single added predicate
--       d.status = 'verified' makes "new review work" a subset of the
--       review set. Everything else (acknowledged versions, Lohn-rejected
--       versions, retired types, data-only exports, re-exports of
--       acknowledged versions) is untouched.

-- =======================================================================
-- 1) internal_lohn_review_states — new work is a subset of the review set
-- =======================================================================
create or replace function public.internal_lohn_review_states(p_branch public.branch_enum)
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
      and d.status = 'verified' -- T5: only versions in the review set are review work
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
-- 2) lohn_complete_applicant_review — with the unchecked-documents gate
-- =======================================================================
create or replace function public.lohn_complete_applicant_review(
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
  v_unchecked integer;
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

  -- The gate: evaluated now, under the workflow lock, from the current
  -- review set — never from what the client says it saw. An empty set
  -- passes (zero documents is a valid, complete review).
  select count(*)::integer into v_unchecked
  from public.internal_lohn_review_document_set(p_applicant_id) rs
  where rs.state = 'unchecked';

  if v_unchecked > 0 then
    raise exception 'unchecked documents remain for %', p_applicant_id
      using errcode = 'P0007', hint = 'unchecked_documents';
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
