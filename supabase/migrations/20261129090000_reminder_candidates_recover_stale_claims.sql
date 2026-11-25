-- Automatic reminders: a stale claim no longer blocks its step forever.
--
-- Problem (verified, existed before schedule v2): an automatic reminder row left in 'claimed' (process crash between
-- claim and finalize, or a send that threw and may have produced an email) was only reaped to 'failed' inside
-- claim_automatic_document_reminder (older than automatic_reminder_claim_staleness_threshold(), 30 minutes). That
-- function is only called for applicants listed by internal_list_automatic_reminder_candidates, which excluded every
-- applicant with ANY 'claimed' or 'sent' row, whatever its age. So a stale claim was never reaped and the applicant
-- never got that reminder step again.
--
-- Fix: the candidate list excludes only 'sent' rows and 'claimed' rows younger than the staleness threshold (a run that
-- is genuinely in flight still blocks a second run). A stale claim makes the applicant a candidate again; the unchanged
-- claim function then reaps it to 'failed' and takes a fresh claim, so recovery is bounded: threshold (30 minutes) plus
-- one 15-minute run, inside the existing retry window (Reminder 1: 15 days after submission; Reminder 2: 19 days after
-- the first send).
--
-- Unchanged: the unique index (applicant_id, reminder_category) for non-failed rows still allows at most one live row
-- per step; a 'sent' row blocks forever; the claim function, finalize, the stable Resend idempotency key per step and
-- applicant, the cut-over date and every other rule of the candidate function. Duplicate-email note: if the stale claim
-- came from a send that actually reached the provider, the retry uses the same idempotency key but a new body (new
-- recovery link), which the provider rejects as an idempotency conflict while its key is retained (recorded as 'failed',
-- retried on later runs); once the key has expired a retry could send one more copy. That is the accepted trade-off of
-- recovering instead of leaving the step stuck.

create or replace function public.internal_list_automatic_reminder_candidates(
  p_category text,
  p_effective_from timestamptz default null
)
 returns table(applicant_id uuid, email text, current_status current_status_enum, is_eu_citizen boolean)
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_effective_from timestamptz;
begin
  if p_category not in ('standard', 'infection_protection') then
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  select coalesce(p_effective_from, s.v2_effective_from) into v_effective_from from public.automatic_reminder_schedule s;

  if p_category = 'standard' then
    -- Reminder 1: one day after the applicant's actual submission.
    return query
    select
      a.id as applicant_id,
      a.email,
      p.current_status,
      p.is_eu_citizen
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.status = 'submitted'
      and a.submitted_at is not null
      and a.submitted_at >= v_effective_from
      and a.submitted_at <= now() - interval '1 day'
      and a.submitted_at >= now() - interval '15 days'
      and not exists (
        select 1 from (select s0.applicant_id from public.applicant_onboarding_suppressions s0 union all select o0.applicant_id from public.applicant_operational_outcomes o0 union all select ar0.applicant_id from public.applicant_archives ar0) sup where sup.applicant_id = a.id
      )
      and not exists (
        select 1
        from public.applicant_document_reminders r
        where r.applicant_id = a.id
          and r.reminder_type = 'automatic_reminder'
          and r.reminder_category = 'standard'
          and (r.status = 'sent' or (r.status = 'claimed' and r.created_at >= now() - public.automatic_reminder_claim_staleness_threshold()))
      );
  else
    -- Reminder 2: five days after the SUCCESSFUL Reminder 1 of the new schedule.
    return query
    select
      a.id as applicant_id,
      a.email,
      p.current_status,
      p.is_eu_citizen
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_reminders first_r
      on first_r.applicant_id = a.id
     and first_r.reminder_type = 'automatic_reminder'
     and first_r.reminder_category = 'standard'
     and first_r.status = 'sent'
     and first_r.schedule_version = 2
    where a.status = 'submitted'
      and first_r.sent_at is not null
      and first_r.sent_at <= now() - interval '5 days'
      and first_r.sent_at >= now() - interval '19 days'
      and not exists (
        select 1 from (select s0.applicant_id from public.applicant_onboarding_suppressions s0 union all select o0.applicant_id from public.applicant_operational_outcomes o0 union all select ar0.applicant_id from public.applicant_archives ar0) sup where sup.applicant_id = a.id
      )
      and not exists (
        select 1
        from public.applicant_document_reminders r
        where r.applicant_id = a.id
          and r.reminder_type = 'automatic_reminder'
          and r.reminder_category = 'infection_protection'
          and (r.status = 'sent' or (r.status = 'claimed' and r.created_at >= now() - public.automatic_reminder_claim_staleness_threshold()))
      );
  end if;
end;
$function$;
