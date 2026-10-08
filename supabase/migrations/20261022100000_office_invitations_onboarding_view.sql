-- Office Einladungen: filter records that are "not required" — applicant-level
-- suppressions (applicant_onboarding_suppressions) and inbound candidates
-- dismissed as unnecessary, which share category 'dismissed' — inside the list RPC,
-- before counting and pagination, so page sizes and totals stay correct.
-- New optional p_onboarding_view: NULL = all (previous behavior), 'active',
-- 'not_required' (category 'dismissed'). No data is changed. The old signature is dropped because
-- keeping both overloads would make calls that omit the new argument ambiguous.

drop function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum);

CREATE FUNCTION public.office_list_zvoove_invitations(p_search text DEFAULT NULL::text, p_category text DEFAULT NULL::text, p_page integer DEFAULT 1, p_page_size integer DEFAULT 25, p_office_branch branch_enum DEFAULT NULL::branch_enum, p_onboarding_view text DEFAULT NULL::text)
 RETURNS TABLE(items jsonb, total_count bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_search text;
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

  if p_category is not null
    and p_category not in ('sent', 'invitation_failed', 'action_required', 'pending', 'awaiting_release', 'dismissed') then
    raise exception 'unsupported category value' using errcode = 'P0004';
  end if;

  -- NULL = every record; 'active' hides both kinds of "not required"
  -- (category 'dismissed'); 'not_required' shows only those.
  if p_onboarding_view is not null and p_onboarding_view not in ('active', 'not_required') then
    raise exception 'unsupported onboarding view value' using errcode = 'P0004';
  end if;

  v_search := nullif(btrim(p_search), '');
  if v_search is not null and length(v_search) > 200 then
    raise exception 'search is too long' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with base as (
    select
      zic.id as inbound_candidate_id,
      zic.zvoove_resource_id,
      coalesce(zic.zvoove_office_id, zl.zvoove_office_id) as zvoove_office_id,
      zic.status as inbound_status,
      zic.last_error_code as inbound_error_code,
      zic.attempt_count as inbound_attempt_count,
      zic.last_attempted_at as inbound_last_attempted_at,
      zic.created_at as discovered_at,
      zic.staged_reason,
      zic.zvoove_entry_date,
      (sup.applicant_id is not null) as onboarding_not_required,
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      a.status::text as applicant_status,
      a.current_step as applicant_current_step,
      -- Someone has opened the onboarding (a magic link was consumed and
      -- a session established) or progressed past the first step.
      (a.id is not null and (a.resume_token_id is not null or a.current_step > 1)) as onboarding_started,
      zl.personalnummer,
      ai.id as invitation_id,
      ai.status as invitation_status,
      ai.last_error_code as invitation_error_code,
      ai.attempt_count as invitation_attempt_count,
      ai.last_attempted_at as invitation_last_attempted_at,
      ai.sent_at as invitation_sent_at,
      corr.email as corrected_email,
      corr.created_at as corrected_at,
      corr.corrected_by,
      corr.correction_kind,
      -- The applicant email was corrected after the invitation had already
      -- been sent (to the previous address); a new invitation is only sent
      -- on an explicit Office request.
      (
        ai.status = 'sent'
        and exists (
          select 1 from public.zvoove_inbound_email_corrections ac
          where ac.applicant_id = a.id
            and ac.correction_kind = 'applicant_email'
            and ac.created_at > ai.sent_at
        )
      ) as email_corrected_after_sent,
      case
        when zic.status = 'awaiting_release' then 'awaiting_release'
        when zic.status = 'dismissed' or sup.applicant_id is not null then 'dismissed'
        when ai.status = 'sent' then 'sent'
        when ai.status in ('failed', 'blocked_data') then 'invitation_failed'
        when zic.status in (
          'email_missing', 'identity_conflict', 'candidate_data_incomplete',
          'candidate_not_found', 'personalnummer_unresolved', 'office_unmapped'
        ) then 'action_required'
        else 'pending'
      end as category
    from public.zvoove_inbound_candidates zic
    left join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
    left join public.applicants a on a.id = zic.applicant_id
    left join public.applicant_profiles p on p.applicant_id = a.id
    left join public.zvoove_links zl on zl.applicant_id = a.id
    left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
    left join public.applicant_invitations ai on ai.zvoove_inbound_candidate_id = zic.id
    left join lateral (
      select c.email, c.created_at, c.corrected_by, c.correction_kind
      from public.zvoove_inbound_email_corrections c
      where c.zvoove_inbound_candidate_id = zic.id
      order by c.created_at desc, c.id desc
      limit 1
    ) corr on true
    where case
        when a.id is not null then p.branch = p_office_branch
        else zob.branch = p_office_branch
      end
  ),
  filtered as (
    select b.*
    from base b
    where (p_category is null or b.category = p_category)
      and (
        p_onboarding_view is null
        or (p_onboarding_view = 'active' and b.category <> 'dismissed')
        or (p_onboarding_view = 'not_required' and b.category = 'dismissed')
      )
      and (
        v_search is null
        or b.zvoove_resource_id ilike '%' || v_search || '%'
        or b.personalnummer ilike '%' || v_search || '%'
        or b.email ilike '%' || v_search || '%'
        or b.corrected_email ilike '%' || v_search || '%'
        or b.first_name ilike '%' || v_search || '%'
        or b.last_name ilike '%' || v_search || '%'
        or (coalesce(b.first_name, '') || ' ' || coalesce(b.last_name, '')) ilike '%' || v_search || '%'
        or (coalesce(b.last_name, '') || ' ' || coalesce(b.first_name, '')) ilike '%' || v_search || '%'
      )
  ),
  counted as (
    select count(*) as row_count from filtered
  ),
  paged as (
    select f.*
    from filtered f
    order by f.discovered_at desc, f.inbound_candidate_id desc
    limit p_page_size
    offset v_offset
  ),
  enriched as (
    select
      pg.discovered_at,
      pg.inbound_candidate_id,
      jsonb_build_object(
        'inbound_candidate_id', pg.inbound_candidate_id,
        'zvoove_resource_id', pg.zvoove_resource_id,
        'zvoove_office_id', pg.zvoove_office_id,
        'inbound_status', pg.inbound_status,
        'inbound_error_code', pg.inbound_error_code,
        'inbound_attempt_count', pg.inbound_attempt_count,
        'inbound_last_attempted_at', pg.inbound_last_attempted_at,
        'discovered_at', pg.discovered_at,
        'applicant_id', pg.applicant_id,
        'first_name', pg.first_name,
        'last_name', pg.last_name,
        'email', pg.email,
        'applicant_status', pg.applicant_status,
        'applicant_current_step', pg.applicant_current_step,
        'personalnummer', pg.personalnummer,
        'invitation_status', pg.invitation_status,
        'invitation_error_code', pg.invitation_error_code,
        'invitation_attempt_count', pg.invitation_attempt_count,
        'invitation_last_attempted_at', pg.invitation_last_attempted_at,
        'invitation_sent_at', pg.invitation_sent_at,
        'latest_attempt_status', att.status,
        'latest_attempt_error_code', att.error_code,
        'latest_attempt_at', att.created_at,
        'corrected_email', pg.corrected_email,
        'corrected_at', pg.corrected_at,
        'corrected_by_name', u.full_name,
        'correction_kind', pg.correction_kind,
        'onboarding_started', coalesce(pg.onboarding_started, false),
        'email_corrected_after_sent', coalesce(pg.email_corrected_after_sent, false),
        'category', pg.category,
        'staged_reason', pg.staged_reason,
        'zvoove_entry_date', pg.zvoove_entry_date,
        'onboarding_not_required', coalesce(pg.onboarding_not_required, false)
      ) as item
    from paged pg
    left join public.office_users u on u.id = pg.corrected_by
    left join lateral (
      select x.status, x.error_code, x.created_at
      from public.applicant_invitation_attempts x
      where x.invitation_id = pg.invitation_id
      order by x.created_at desc, x.id desc
      limit 1
    ) att on true
  )
  select
    coalesce(
      (select jsonb_agg(en.item order by en.discovered_at desc, en.inbound_candidate_id desc) from enriched en),
      '[]'::jsonb
    ) as items,
    (select c.row_count from counted c) as total_count;
end;
$function$;

revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum, text) from public;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum, text) from anon;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum, text) from authenticated;
grant execute on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum, text) to service_role;
