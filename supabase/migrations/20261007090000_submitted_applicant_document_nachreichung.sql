-- Nachreichung for submitted applicants with missing documents (P1-B).
--
-- Investigation before writing this: submit_applicant_onboarding never
-- required documents, so an applicant can already submit with
-- documents still missing. What was broken is everything *after* that
-- submission:
--
--   (a) internal_list_automatic_reminder_candidates only ever returned
--       in_progress applicants, so a submitted applicant with missing
--       documents never received the automatic reminder at all;
--   (b) the post-submission upload exception on the four document-
--       mutation RPCs (applicant_has_open_document_request, see
--       20260826090000_document_reminder_workflow.sql section 9) was
--       only ever opened by a manual Office "Nachreichung anfordern" —
--       so even a submitted applicant who did get an automatic reminder
--       while still in_progress landed on a read-only Documents page.
--
-- This migration closes both gaps by reusing the existing mechanisms
-- rather than adding a new one. No table, column, enum, index, or
-- signature changes; three function bodies only, each CREATE OR
-- REPLACE with an unchanged signature.
--
-- Sections:
--   1) applicant_has_open_document_request — a *sent* automatic
--      reminder now opens its named document types for a submitted
--      applicant, exactly like a manual Office request already does.
--      The missing-document list stored on that reminder row was
--      computed by the application layer's authoritative
--      computeMissingOrRejectedDocuments at send time, so no
--      applicability/"missing" logic is duplicated here. Same
--      stateless "open until verified" semantics as before. 'claimed'
--      and 'failed' automatic rows never open anything (no email with
--      a link ever reached the applicant). Manual-request behavior is
--      unchanged.
--   2) applicant_open_document_request_requirement_ids — the same
--      widening for the set-returning display counterpart, restricted
--      to a submitted applicant for the automatic part so an in_progress
--      applicant's Documents page is unchanged (in_progress applicants
--      already have full upload access through the ordinary path).
--   3) internal_list_automatic_reminder_candidates — additionally
--      returns a *submitted* applicant submitted within the last 14
--      days (the infection_protection deadline is 7 days after first
--      activity, so every category's deadline for a fresh submission
--      still falls inside this window; it also keeps the job from
--      rescanning every historical submission on every 15-minute run,
--      since applicants never leave 'submitted' through any RPC today).
--      The Office workflow status is deliberately NOT a filter: since
--      20261006090000_zvoove_incremental_export.sql, export_ready/
--      exported describe the applicant/profile transfer only, and
--      documents follow their own lifecycle (a profile can be exported
--      while a required document is still outstanding and later be
--      transferred on its own), so an exported applicant who still has
--      an outstanding document is reminded like any other.
--      Thresholds, the once-per-category claim exclusivity, and the
--      application-layer "is anything actually missing" check are all
--      untouched, so reminders still stop as soon as nothing is missing
--      and a category that was already sent (in_progress or submitted)
--      is never sent again.
--
-- Zvoove export: nothing here touches the export RPCs or the workflow.
-- Documents supplied through this Nachreichung go through the normal
-- Office review, and once verified are transferred by the existing
-- incremental ("documents_only") export for an already exported
-- applicant.

-- ---------------------------------------------------------------------
-- 1) applicant_has_open_document_request
-- ---------------------------------------------------------------------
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
  );
$$;

revoke all on function public.applicant_has_open_document_request(uuid, uuid) from public;
revoke all on function public.applicant_has_open_document_request(uuid, uuid) from anon;
revoke all on function public.applicant_has_open_document_request(uuid, uuid) from authenticated;
grant execute on function public.applicant_has_open_document_request(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 2) applicant_open_document_request_requirement_ids
-- ---------------------------------------------------------------------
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
    );
$$;

revoke all on function public.applicant_open_document_request_requirement_ids(uuid) from public;
revoke all on function public.applicant_open_document_request_requirement_ids(uuid) from anon;
revoke all on function public.applicant_open_document_request_requirement_ids(uuid) from authenticated;
grant execute on function public.applicant_open_document_request_requirement_ids(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 3) internal_list_automatic_reminder_candidates
-- ---------------------------------------------------------------------
create or replace function public.internal_list_automatic_reminder_candidates(
  p_category text
)
returns table (
  applicant_id uuid,
  email text,
  current_status public.current_status_enum,
  is_eu_citizen boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_threshold interval;
begin
  if p_category = 'standard' then
    v_threshold := interval '48 hours';
  elsif p_category = 'infection_protection' then
    v_threshold := interval '7 days';
  else
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  return query
  select
    a.id as applicant_id,
    a.email,
    p.current_status,
    p.is_eu_citizen
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where (
      a.status = 'in_progress'
      or (
        a.status = 'submitted'
        and a.submitted_at >= now() - interval '14 days'
      )
    )
    and a.first_activity_at is not null
    and a.first_activity_at <= now() - v_threshold
    and not exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'automatic_reminder'
        and r.reminder_category = p_category
        and r.status in ('claimed', 'sent')
    );
end;
$$;

revoke all on function public.internal_list_automatic_reminder_candidates(text) from public;
revoke all on function public.internal_list_automatic_reminder_candidates(text) from anon;
revoke all on function public.internal_list_automatic_reminder_candidates(text) from authenticated;
grant execute on function public.internal_list_automatic_reminder_candidates(text) to service_role;
