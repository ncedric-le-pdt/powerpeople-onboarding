-- Forward-only correction (Ticket 5.8.2 Correction): complete_documents_step
-- previously gated advancement on get_document_completion, rejecting with
-- P0003 whenever a required document was missing. The confirmed business
-- rule is that required documents are required by the office but must
-- never block the applicant from continuing to Review: missing required
-- documents remain visible as missing, may be uploaded later, and may
-- later trigger reminder emails, but completion of the Documents step
-- itself is unconditional (beyond the existing applicant-exists and
-- in_progress checks already used by every other step-completion RPC).
--
-- get_document_completion is left completely unchanged — it continues to
-- report required_count, completed_required_count, and is_complete for
-- future reminder/reporting use. It is no longer called from here.
--
-- No blocks_progress column is introduced; the on/off behavior is simply
-- removed from this function rather than made configurable.
--
-- Because complete_documents_step already exists with this exact
-- signature, it is explicitly revoked and dropped first, so exactly one
-- overload exists after this migration.

revoke all on function public.complete_documents_step(uuid) from public;
revoke all on function public.complete_documents_step(uuid) from anon;
revoke all on function public.complete_documents_step(uuid) from authenticated;
revoke all on function public.complete_documents_step(uuid) from service_role;

drop function public.complete_documents_step(uuid);

create function public.complete_documents_step(
  p_applicant_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 7),
    last_activity_at = now()
  where id = p_applicant_id;

  return p_applicant_id;
end;
$$;

revoke all on function public.complete_documents_step(uuid) from public;
revoke all on function public.complete_documents_step(uuid) from anon;
revoke all on function public.complete_documents_step(uuid) from authenticated;
grant execute on function public.complete_documents_step(uuid) to service_role;
