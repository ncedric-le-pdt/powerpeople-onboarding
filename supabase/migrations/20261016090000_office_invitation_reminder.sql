-- Office "Einladungs-Erinnerung" — a manual reminder for an applicant who
-- was invited but has not finished onboarding.
--
-- Reuses the existing mechanisms instead of adding parallel ones:
--   * links are applicant_recovery_tokens rows (redirect_target = null),
--     consumed by the existing /onboarding/recover/<token> route, which
--     already sends a never-started applicant to Welcome and a started one
--     to current_step + 1 (the "Continue" behaviour);
--   * the Kommunikationsverlauf is applicant_document_reminders, which both
--     history RPCs already read without filtering by type, so a new
--     reminder_type shows up there with no change to either RPC.
--
-- This is deliberately NOT the automatic reminder: no automatic_reminder
-- row is read, written or blocked, so its timer, eligibility and the
-- one-active-automatic unique index are unaffected. Every function that
-- grants document access (applicant_has_open_document_request, the
-- Nachreichung queue/activity functions, the Lohn views) filters on
-- reminder_type explicitly and also matches on missing_document_types, so
-- an invitation_reminder row (empty array) is inert for all of them.
--
-- Sections:
--   1) applicant_document_reminders: allow reminder_type
--      'invitation_reminder' and an empty missing_document_types for it.
--   2) office_claim_invitation_reminder — one transaction, under row locks:
--      authoritative branch + eligibility check, token mint, 'claimed' row.
--      Nothing is written for an ineligible applicant (no token, no row).
--   3) office_finalize_invitation_reminder — claimed -> sent | failed.
--      A failed send also retires the never-delivered token.
--
-- Raw tokens never reach the database: the caller passes the hash only.

-- ---------------------------------------------------------------------
-- 1) Table constraints
-- ---------------------------------------------------------------------
alter table public.applicant_document_reminders
  drop constraint applicant_document_reminders_reminder_type_check;

alter table public.applicant_document_reminders
  add constraint applicant_document_reminders_reminder_type_check
    check (reminder_type in ('automatic_reminder', 'office_missing_documents_request', 'invitation_reminder'));

alter table public.applicant_document_reminders
  drop constraint applicant_document_reminders_missing_document_types_check;

-- An invitation reminder is about the invitation, not about documents.
alter table public.applicant_document_reminders
  add constraint applicant_document_reminders_missing_document_types_check
    check (
      (reminder_type = 'invitation_reminder' and missing_document_types = '{}')
      or (reminder_type <> 'invitation_reminder' and array_length(missing_document_types, 1) > 0)
    );

alter table public.applicant_document_reminders
  add constraint applicant_document_reminders_invitation_reminder_is_manual
    check (reminder_type <> 'invitation_reminder' or source = 'office');

-- ---------------------------------------------------------------------
-- 2) office_claim_invitation_reminder
-- ---------------------------------------------------------------------
-- outcome (returned, not raised; every non-'claimed' outcome wrote nothing):
--   claimed                 reminder_id/variant/recipient_email/... are set
--   onboarding_completed    applicant is no longer in_progress
--   not_eligible            not an imported candidate with an applicant
--   invitation_not_sent     the invitation has not been sent (yet)
--   email_corrected_resend_needed  the email was corrected after the send;
--                           the corrected address has not received its
--                           invitation yet
--   invalid_email           stored applicant email is unusable
--   duplicate               a reminder for this applicant is still in flight
--                           (double click / concurrent request)
-- variant:
--   start_existing  never started, an unconsumed unexpired invitation
--                   link exists: the new link keeps that invitation's
--                   expiry (the 3-day window is not extended)
--   start_fresh     never started, no valid link left: fresh 3-day link
--   continue        started, not submitted: Continue link, 3-day expiry
-- Raised: P0004 invalid input; P0002 unknown candidate, other branch or
-- unknown/mismatched office user (indistinguishable on purpose).
create function public.office_claim_invitation_reminder(
  p_inbound_candidate_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_token_hash text,
  p_fresh_expires_at timestamptz
)
returns table (
  outcome text,
  reminder_id uuid,
  variant text,
  recipient_email text,
  first_name text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inbound_status text;
  v_applicant_id uuid;
  v_email text;
  v_applicant_status public.applicant_status_enum;
  v_resume_token_id uuid;
  v_current_step integer;
  v_first_name text;
  v_invitation_status text;
  v_invitation_sent_at timestamptz;
  v_valid_expiry timestamptz;
  v_variant text;
  v_expiry timestamptz;
  v_token_id uuid;
  v_reminder_id uuid;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if p_token_hash is null or btrim(p_token_hash) = '' or p_fresh_expires_at is null or p_fresh_expires_at <= now() then
    raise exception 'invalid token hash or expiry' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u
    where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  -- Branch comes from the applicant's own profile, never from the caller's
  -- claim about the applicant.
  select zic.status, zic.applicant_id, p.first_name
  into v_inbound_status, v_applicant_id, v_first_name
  from public.zvoove_inbound_candidates zic
  join public.applicant_profiles p on p.applicant_id = zic.applicant_id
  where zic.id = p_inbound_candidate_id
    and p.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  -- Serializes concurrent reminders for the same applicant.
  select lower(btrim(a.email)), a.status, a.resume_token_id, a.current_step
  into v_email, v_applicant_status, v_resume_token_id, v_current_step
  from public.applicants a
  where a.id = v_applicant_id
  for update;

  if v_applicant_status <> 'in_progress' then
    outcome := 'onboarding_completed';
    return next;
    return;
  end if;

  if v_inbound_status <> 'imported' then
    outcome := 'not_eligible';
    return next;
    return;
  end if;

  select ai.status, ai.sent_at into v_invitation_status, v_invitation_sent_at
  from public.applicant_invitations ai
  where ai.zvoove_inbound_candidate_id = p_inbound_candidate_id;

  if v_invitation_status is distinct from 'sent' then
    outcome := 'invitation_not_sent';
    return next;
    return;
  end if;

  -- "Sent" must mean the CURRENT address received the invitation. An
  -- applicant_email correction newer than the send (the same test
  -- office_request_zvoove_invitation_resend uses) means it did not: the
  -- old tokens were retired and Office must use "Neue Einladung senden".
  if exists (
    select 1 from public.zvoove_inbound_email_corrections c
    where c.applicant_id = v_applicant_id
      and c.correction_kind = 'applicant_email'
      and c.created_at > v_invitation_sent_at
  ) then
    outcome := 'email_corrected_resend_needed';
    return next;
    return;
  end if;

  if v_email is null or length(v_email) < 3 or length(v_email) > 254
    or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    outcome := 'invalid_email';
    return next;
    return;
  end if;

  -- A claim whose process died never finalizes; it must not block forever.
  update public.applicant_document_reminders r
  set status = 'failed'
  where r.applicant_id = v_applicant_id
    and r.reminder_type = 'invitation_reminder'
    and r.status = 'claimed'
    and r.created_at < now() - interval '10 minutes';

  -- Technical duplicate protection only (double click, concurrent
  -- requests): a reminder still in flight blocks another. There is
  -- deliberately NO cooldown after a finished reminder — Office may send
  -- another whenever it chooses. The applicant row lock above serializes
  -- concurrent claims, so exactly one of them sees no in-flight row.
  if exists (
    select 1 from public.applicant_document_reminders r
    where r.applicant_id = v_applicant_id
      and r.reminder_type = 'invitation_reminder'
      and r.status = 'claimed'
  ) then
    outcome := 'duplicate';
    return next;
    return;
  end if;

  if v_resume_token_id is not null or v_current_step > 1 then
    v_variant := 'continue';
    v_expiry := p_fresh_expires_at;
  else
    select max(t.expires_at) into v_valid_expiry
    from public.applicant_recovery_tokens t
    where t.applicant_id = v_applicant_id
      and t.consumed_at is null
      and t.redirect_target is null
      and t.expires_at > now();

    if v_valid_expiry is not null then
      v_variant := 'start_existing';
      v_expiry := v_valid_expiry;
    else
      v_variant := 'start_fresh';
      v_expiry := p_fresh_expires_at;
    end if;
  end if;

  -- Additive: earlier tokens are left exactly as they are.
  insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at, redirect_target)
  values (v_applicant_id, p_token_hash, v_expiry, null)
  returning id into v_token_id;

  insert into public.applicant_document_reminders (
    applicant_id, reminder_type, status, sent_by, recipient_email,
    missing_document_types, recovery_token_id
  )
  values (
    v_applicant_id, 'invitation_reminder', 'claimed', p_office_user_id, v_email,
    '{}', v_token_id
  )
  returning id into v_reminder_id;

  outcome := 'claimed';
  reminder_id := v_reminder_id;
  variant := v_variant;
  recipient_email := v_email;
  first_name := v_first_name;
  expires_at := v_expiry;
  return next;
end;
$$;

revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamptz) from public;
revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamptz) from anon;
revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamptz) from authenticated;
grant execute on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- 3) office_finalize_invitation_reminder
-- ---------------------------------------------------------------------
-- Fenced by reminder id, type, current 'claimed' status and the office
-- user who claimed it. Returns false when nothing was finalized (already
-- finalized, reaped or not this user's) — the caller never treats that as
-- a successful send record.
create function public.office_finalize_invitation_reminder(
  p_reminder_id uuid,
  p_office_user_id uuid,
  p_status text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token_id uuid;
begin
  if p_reminder_id is null or p_office_user_id is null or p_status not in ('sent', 'failed') then
    raise exception 'invalid finalize input' using errcode = 'P0004';
  end if;

  update public.applicant_document_reminders r
  set status = p_status,
      sent_at = case when p_status = 'sent' then now() else null end
  where r.id = p_reminder_id
    and r.reminder_type = 'invitation_reminder'
    and r.status = 'claimed'
    and r.sent_by = p_office_user_id
  returning r.recovery_token_id into v_token_id;

  if not found then
    return false;
  end if;

  -- The email was not delivered, so the link in it was never seen.
  if p_status = 'failed' and v_token_id is not null then
    update public.applicant_recovery_tokens t
    set consumed_at = now()
    where t.id = v_token_id and t.consumed_at is null;
  end if;

  return true;
end;
$$;

revoke all on function public.office_finalize_invitation_reminder(uuid, uuid, text) from public;
revoke all on function public.office_finalize_invitation_reminder(uuid, uuid, text) from anon;
revoke all on function public.office_finalize_invitation_reminder(uuid, uuid, text) from authenticated;
grant execute on function public.office_finalize_invitation_reminder(uuid, uuid, text) to service_role;
