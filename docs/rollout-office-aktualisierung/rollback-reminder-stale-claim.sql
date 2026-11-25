-- Rollback of 20261129090000_reminder_candidates_recover_stale_claims.sql: the candidate list excludes every 'claimed' row again.
begin;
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
          and r.status in ('claimed', 'sent')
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
          and r.status in ('claimed', 'sent')
      );
  end if;
end;
$function$;
commit;
