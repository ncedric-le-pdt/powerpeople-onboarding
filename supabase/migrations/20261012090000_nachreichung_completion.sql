-- Explicit "Fertig" for a Nachreichung visit.
--
-- Why a (tiny) persisted record: whether the applicant has *finished* a
-- Nachreichung visit is not derivable from documents/requests alone —
-- uploading a file only means the applicant has supplied something, not
-- that they are done. Without a record the confirmation would vanish on
-- refresh and a double click could not be told apart from a first click.
--
-- What it is NOT: not a workflow status, not a document status, not a
-- request status. Clicking Fertig does not verify, export, notify, close
-- or change any document request, and does not touch the applicant or
-- Office workflow. The Office queue (office_get_document_update_queue)
-- is derived from documents + requests only and is unaffected: a
-- document the applicant supplied is "Nachgereicht" with or without
-- Fertig.
--
-- Model: one row per applicant holding the time of the latest Fertig.
-- The visit counts as finished only while that time is not older than
-- the newest Nachreichung activity (an upload of a currently requested
-- document, or a newly issued request). So a later upload or a new
-- request/rejection automatically re-opens the visit; partial
-- completion needs no special case because open requests stay open.
--
-- Rows are created/updated only through complete_applicant_nachreichung
-- (SECURITY DEFINER, service_role-only); the table itself is not
-- writable by any client role.

create table public.applicant_nachreichung_completions (
  applicant_id uuid primary key
    references public.applicants (id) on delete cascade,
  completed_at timestamptz not null
);

alter table public.applicant_nachreichung_completions enable row level security;

grant select (applicant_id, completed_at)
on public.applicant_nachreichung_completions to service_role;

-- Newest Nachreichung activity of an applicant: the latest upload of a
-- currently requested document, or the latest request naming a
-- currently open document type. Null when nothing is open.
create function public.internal_nachreichung_activity_at(p_applicant_id uuid)
returns timestamptz
language sql
security definer
set search_path = ''
stable
as $$
  with open_reqs as (
    select o.requirement_id, req.document_type
    from public.applicant_open_document_request_requirement_ids(p_applicant_id) o
    join public.applicant_document_requirements req on req.id = o.requirement_id
  )
  select greatest(
    (select max(d.uploaded_at)
       from public.applicant_documents d
       join open_reqs q on q.requirement_id = d.requirement_id
      where d.status = 'uploaded'),
    (select max(case when r.reminder_type = 'automatic_reminder' then r.sent_at else r.created_at end)
       from public.applicant_document_reminders r
      where r.applicant_id = p_applicant_id
        and (r.reminder_type = 'office_missing_documents_request'
             or (r.reminder_type = 'automatic_reminder' and r.status = 'sent'))
        and exists (select 1 from open_reqs q where q.document_type = any(r.missing_document_types)))
  );
$$;

revoke all on function public.internal_nachreichung_activity_at(uuid) from public;
revoke all on function public.internal_nachreichung_activity_at(uuid) from anon;
revoke all on function public.internal_nachreichung_activity_at(uuid) from authenticated;
revoke all on function public.internal_nachreichung_activity_at(uuid) from service_role;

-- has_supplied: at least one currently requested document is uploaded
--               (so "Fertig" is meaningful);
-- finished:     the applicant clicked Fertig after the newest activity.
create function public.get_applicant_nachreichung_state(p_applicant_id uuid)
returns table (
  has_supplied boolean,
  finished boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_supplied boolean;
  v_activity timestamptz;
begin
  select exists (
    select 1
    from public.applicant_open_document_request_requirement_ids(p_applicant_id) o
    join public.applicant_documents d on d.requirement_id = o.requirement_id
    where d.status = 'uploaded'
  ) into v_supplied;

  v_activity := public.internal_nachreichung_activity_at(p_applicant_id);

  has_supplied := v_supplied;
  finished := v_supplied and v_activity is not null and exists (
    select 1
    from public.applicant_nachreichung_completions c
    where c.applicant_id = p_applicant_id
      and c.completed_at >= v_activity
  );
  return next;
end;
$$;

revoke all on function public.get_applicant_nachreichung_state(uuid) from public;
revoke all on function public.get_applicant_nachreichung_state(uuid) from anon;
revoke all on function public.get_applicant_nachreichung_state(uuid) from authenticated;
grant execute on function public.get_applicant_nachreichung_state(uuid) to service_role;

-- Records Fertig. Idempotent: a repeated call (double click, retry,
-- refresh) while already finished changes nothing (changed = false).
-- Requires a submitted applicant who has actually supplied at least one
-- currently requested document; it never requires *all* requested
-- documents (partial completion is intended). Does not touch documents,
-- requests, tokens, workflow, or anything exported.
create function public.complete_applicant_nachreichung(p_applicant_id uuid)
returns table (
  finished boolean,
  changed boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_activity timestamptz;
  v_changed boolean;
begin
  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'submitted' then
    raise exception 'applicant has no Nachreichung to finish'
      using errcode = 'P0003';
  end if;

  if not exists (
    select 1
    from public.applicant_open_document_request_requirement_ids(p_applicant_id) o
    join public.applicant_documents d on d.requirement_id = o.requirement_id
    where d.status = 'uploaded'
  ) then
    raise exception 'no requested document has been supplied'
      using errcode = 'P0003';
  end if;

  v_activity := public.internal_nachreichung_activity_at(p_applicant_id);

  -- The primary key serializes concurrent first clicks; the WHERE makes
  -- a repeat while already finished a no-op.
  insert into public.applicant_nachreichung_completions as c (applicant_id, completed_at)
  values (p_applicant_id, now())
  on conflict (applicant_id) do update
    set completed_at = now()
    where c.completed_at < v_activity;
  get diagnostics v_changed = row_count;

  finished := true;
  changed := v_changed;
  return next;
end;
$$;

revoke all on function public.complete_applicant_nachreichung(uuid) from public;
revoke all on function public.complete_applicant_nachreichung(uuid) from anon;
revoke all on function public.complete_applicant_nachreichung(uuid) from authenticated;
grant execute on function public.complete_applicant_nachreichung(uuid) to service_role;
