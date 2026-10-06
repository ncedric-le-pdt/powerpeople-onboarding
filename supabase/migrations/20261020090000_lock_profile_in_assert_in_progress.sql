-- T7: freeze applicant profile-step writes against a concurrent submission.
--
-- assert_applicant_in_progress is the first statement of every applicant
-- profile-step writer (update_personal_data, update_address,
-- update_bank_details, update_additional_info and the three employment
-- writers). It read applicants.status with a plain SELECT, so this
-- interleaving was possible:
--
--   save:    assert_applicant_in_progress  -> sees 'in_progress'
--   submit:  locks + updates the profile row, sets 'submitted', commits
--   save:    its UPDATE of applicant_profiles had been waiting on the
--            submit's row lock; it now proceeds and overwrites the profile
--            of an applicant who is already submitted
--
-- Office, export and Zvoove would then read profile data that differs from
-- what the applicant declared correct. T6 closed this for the employment
-- writers with an explicit profile lock; this migration closes it for all
-- remaining writers in one place.
--
-- The only change: the applicant's profile row is locked FOR UPDATE before
-- the status is read. That is the same lock, taken first, as
-- submit_applicant_onboarding (profile -> applicants), and every caller goes
-- on to UPDATE applicant_profiles and then applicants, so the lock order is
-- identical everywhere and no cycle is introduced. A row lock taken inside a
-- function is held until the end of the surrounding transaction (the calling
-- RPC), not until the helper returns. A save that waited here therefore sees
-- the committed 'submitted' status and is refused with P0003 exactly like a
-- save that arrived after the submission.
--
-- Unchanged: signature, return type, SECURITY DEFINER, empty search_path,
-- volatility, the P0002/P0003 conditions and messages, and the privileges
-- (restated below). A missing profile row locks nothing and the status check
-- behaves exactly as before; the calling writer still raises its own P0002
-- for a missing profile at its UPDATE. The employment writers' T6 locks stay
-- (re-entrant in the same transaction, harmless). Document RPCs do not call
-- this helper and are not affected, so Nachreichung after submission is
-- unchanged.

create or replace function public.assert_applicant_in_progress(
  p_applicant_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
begin
  -- T7: lock the profile row first (same order as submit_applicant_onboarding).
  perform 1
  from public.applicant_profiles
  where applicant_id = p_applicant_id
  for update;

  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;
end;
$$;

revoke all on function public.assert_applicant_in_progress(uuid) from public;
revoke all on function public.assert_applicant_in_progress(uuid) from anon;
revoke all on function public.assert_applicant_in_progress(uuid) from authenticated;
grant execute on function public.assert_applicant_in_progress(uuid) to service_role;
