-- Invitation pass: list only invitations that claim_zvoove_invitation could claim right now, oldest first.
--
-- The pass used to read 20 rows in status pending / failed / claimed with no ordering and no eligibility check,
-- then ask claim_zvoove_invitation for each. A row that can never be claimed again (its applicant is no longer
-- in_progress, archived, suppressed or has an operational outcome) or one still inside the failed back-off stays
-- in that set. With 20 or more such rows a new invitation need not be picked up at all, and without ordering the
-- choice among the rest is arbitrary. Production had 0 such rows on 2026-12-02: this is preventive.
--
-- This function repeats the WHERE clause of claim_zvoove_invitation (20261120110000_applicant_archive_restore.sql)
-- exactly. An integration test asserts, row by row, that the two agree. If the claim predicate changes, change
-- this function in the same migration.
--
-- Read-only. Same privileges as the claim function: service_role only. No existing row, function or setting changes.

-- Apply as postgres (psql -U postgres -1 -v ON_ERROR_STOP=1). The function must be owned by the same role as
-- claim_zvoove_invitation; the guard below refuses any other role, and the final block rolls everything back unless the
-- resulting privileges are exactly: owner and service_role may execute, PUBLIC, anon and authenticated may not.

do $$
begin
  if current_user <> 'postgres' then
    raise exception 'zvoove_invitation_list_claimable: must run as postgres, not %', current_user;
  end if;
end $$;

create function public.zvoove_invitation_list_claimable(p_limit integer)
returns table (id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid limit' using errcode = 'P0004';
  end if;

  return query
  select ai.id
  from public.applicant_invitations ai
  where (
      ai.status = 'pending'
      or (ai.status = 'failed' and ai.last_attempted_at < now() - public.zvoove_invitation_failed_backoff_threshold())
      or (ai.status = 'claimed' and ai.claimed_at < now() - public.zvoove_invitation_claim_staleness_threshold())
    )
    and exists (
      select 1 from public.applicants a
      where a.id = ai.applicant_id
        and a.status = 'in_progress'
    )
    and not exists (
      select 1 from (select s0.applicant_id from public.applicant_onboarding_suppressions s0 union all select o0.applicant_id from public.applicant_operational_outcomes o0 union all select ar0.applicant_id from public.applicant_archives ar0) sup where sup.applicant_id = ai.applicant_id
    )
  order by coalesce(ai.last_attempted_at, ai.created_at), ai.id
  limit p_limit;
end;
$$;

revoke all on function public.zvoove_invitation_list_claimable(integer) from public;
revoke all on function public.zvoove_invitation_list_claimable(integer) from anon;
revoke all on function public.zvoove_invitation_list_claimable(integer) from authenticated;
grant execute on function public.zvoove_invitation_list_claimable(integer) to service_role;

do $$
declare
  f regprocedure := 'public.zvoove_invitation_list_claimable(integer)'::regprocedure;
  v_extra text;
begin
  select string_agg(distinct case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end, ', ') into v_extra
  from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.oid = f and a.privilege_type = 'EXECUTE'
    and a.grantee <> p.proowner and a.grantee <> 'service_role'::regrole;
  if v_extra is not null then
    raise exception 'zvoove_invitation_list_claimable: unexpected execute grant to %', v_extra;
  end if;
  if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute') then
    raise exception 'zvoove_invitation_list_claimable: a browser role can execute it';
  end if;
  if not has_function_privilege('service_role', f, 'execute') then
    raise exception 'zvoove_invitation_list_claimable: service_role cannot execute it';
  end if;
  if (select p.proowner from pg_proc p where p.oid = f)
     is distinct from (select p.proowner from pg_proc p where p.oid = 'public.claim_zvoove_invitation(uuid)'::regprocedure) then
    raise exception 'zvoove_invitation_list_claimable: owner differs from claim_zvoove_invitation';
  end if;
end $$;
