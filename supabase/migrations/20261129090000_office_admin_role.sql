-- ADM-01: Administrator role.
--
-- Apply in ONE transaction (psql -1). The role and the Administrator-only restriction of the two document
-- actions must appear together: there is no state in which an Administrator can exist while ordinary
-- Office users may still use "Erledigt" / "Nicht erforderlich".
--
-- 1) office_users gains role ('office' | 'admin') and deactivated_at. Existing rows are Office accounts and
--    keep their branch; an Administrator has no assigned branch.
-- 2) Only the database owner can write role or deactivated_at, or touch an Administrator row at all.
-- 3) Authorization goes through two helpers. Office: the assigned branch. Administrator: whatever branch the
--    server selected for this request, still compared with the record's own branch by every function.
--    A deactivated account is refused everywhere.
-- 4) Existing functions are their live definitions with only the authorization lines changed, plus an
--    acting-account check where only the record's branch was compared, a selected-branch parameter where the
--    branch was derived from the account, and the 'admin' role in the staff change history.
--
-- Lohn tables, accounts and functions are not changed.

-- ---------------------------------------------------------------------
-- 1) Accounts
-- ---------------------------------------------------------------------
alter table public.office_users
  add column role text not null default 'office'
    constraint office_users_role_check check (role in ('office', 'admin')),
  add column deactivated_at timestamptz,
  alter column branch drop not null,
  add constraint office_users_branch_matches_role
    check ((role = 'office' and branch is not null) or (role = 'admin' and branch is null));

-- Explicit privileges: production default privileges are not relied on.
revoke all on table public.office_users from public, anon, authenticated, service_role;
grant select (id, full_name, branch, role) on public.office_users to authenticated;
grant select (id, full_name, branch, role, deactivated_at),
      insert (id, full_name, branch),
      update (id, full_name, branch)
  on public.office_users to service_role;

-- A deactivated account cannot even read its own row, so every application version, including the one before
-- this migration, treats it as "not an Office user" on its next request.
drop policy "office users can read own row" on public.office_users;
create policy "office users can read own row"
  on public.office_users
  for select
  to authenticated
  using (auth.uid() = id and deactivated_at is null);

-- Column privileges alone would let the application key move an Administrator row to another login by
-- updating id. Administrator rows are therefore reserved for the database owner. SECURITY INVOKER on purpose:
-- current_user is the writer. Foreign-key cascades (deleting the Auth user) run as the table owner and pass.
create function public.guard_office_admin_rows()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user not in ('postgres', 'supabase_admin')
     and ((tg_op <> 'INSERT' and old.role = 'admin') or (tg_op <> 'DELETE' and new.role = 'admin')) then
    raise exception 'administrator accounts are managed by the database owner only' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.guard_office_admin_rows() from public, anon, authenticated, service_role;

create trigger guard_office_admin_rows
  before insert or update or delete on public.office_users
  for each row execute function public.guard_office_admin_rows();

-- ---------------------------------------------------------------------
-- 2) Authorization helpers (no grants: callable only from SECURITY DEFINER functions)
-- ---------------------------------------------------------------------
create function public.internal_office_actor_in_branch(p_user_id uuid, p_branch public.branch_enum)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user_id is not null and p_branch is not null and exists (
    select 1 from public.office_users u
    where u.id = p_user_id
      and u.deactivated_at is null
      and (u.role = 'admin' or u.branch = p_branch)
  );
$$;

revoke all on function public.internal_office_actor_in_branch(uuid, public.branch_enum)
  from public, anon, authenticated, service_role;

create function public.internal_office_actor_is_admin(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.office_users u
    where u.id = p_user_id and u.deactivated_at is null and u.role = 'admin'
  );
$$;

revoke all on function public.internal_office_actor_is_admin(uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 3) Staff change history records the Administrator role
-- ---------------------------------------------------------------------
alter table public.applicant_change_events
  drop constraint applicant_change_events_actor_role_check,
  add constraint applicant_change_events_actor_role_check check (actor_role in ('office', 'lohn', 'admin'));

-- ---------------------------------------------------------------------
-- 3b) Attribution of the two document actions
--
-- Who acted, in which role, under which name and for which branch, stored on the action row itself and
-- written by the same statement that records the action. Rows that exist already stay NULL: nothing is
-- reconstructed or rewritten. The name is a snapshot and lives as long as the row, which is deleted with
-- its requirement or applicant exactly as before. No grant changes: the application key cannot write
-- these tables, and no browser role can read them.
-- ---------------------------------------------------------------------
alter table public.applicant_document_requirement_completions
  add column actor_role text,
  add column actor_name text,
  add column branch public.branch_enum,
  add constraint applicant_document_requirement_completions_actor_context check (
    (actor_role is null and actor_name is null and branch is null)
    or (actor_role is not null and actor_role in ('office', 'admin')
        and actor_name is not null and btrim(actor_name) <> '' and branch is not null));

alter table public.applicant_document_requirement_waivers
  add column actor_role text,
  add column actor_name text,
  add column branch public.branch_enum,
  add constraint applicant_document_requirement_waivers_actor_context check (
    (actor_role is null and actor_name is null and branch is null)
    or (actor_role is not null and actor_role in ('office', 'admin')
        and actor_name is not null and btrim(actor_name) <> '' and branch is not null));

-- ---------------------------------------------------------------------
-- 4) Functions
-- ---------------------------------------------------------------------
drop function public.authorize_historical_receipt_generation(uuid, uuid, text);

CREATE FUNCTION public.authorize_historical_receipt_generation(p_applicant_id uuid, p_authorized_by uuid, p_reason text, p_office_branch public.branch_enum DEFAULT NULL::public.branch_enum)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_sub public.applicant_submissions%rowtype;
begin
  if p_applicant_id is null or p_authorized_by is null or p_reason is null
     or char_length(btrim(p_reason)) not between 5 and 1000 then
    raise exception 'applicant, authorizing user and a reason of 5-1000 characters are required' using errcode = 'P0004';
  end if;
  -- The authorizing account must be allowed to work in the applicant's branch. An Administrator has no
  -- assigned branch and must name the selected one; an Office user's own branch is used when none is named.
  if not exists (
    select 1 from public.applicant_profiles p
    where p.applicant_id = p_applicant_id
      and p.branch = coalesce(p_office_branch, (select u.branch from public.office_users u where u.id = p_authorized_by))
      and public.internal_office_actor_in_branch(p_authorized_by, p.branch)
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;
  select s.* into v_sub from public.applicant_submissions s where s.applicant_id = p_applicant_id;
  if not found then
    raise exception 'no submission evidence exists; nothing can be generated' using errcode = 'P0003';
  end if;
  insert into public.submission_receipt_historical_authorizations (applicant_id, authorized_by, reason)
  values (p_applicant_id, p_authorized_by, btrim(p_reason))
  on conflict (applicant_id) do nothing;
end;
$function$;

revoke all on function public.authorize_historical_receipt_generation(uuid, uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.authorize_historical_receipt_generation(uuid, uuid, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.internal_belehrung_assert_office_scope(p_applicant_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  -- Unknown user, wrong branch, unknown applicant, other branch's
  -- applicant and a non-exported applicant are all the same P0002.
  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) or not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) e
    where e.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;
end;
$function$;

revoke all on function public.internal_belehrung_assert_office_scope(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.internal_information_request_assert_scope(p_applicant_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) or not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;
end;
$function$;

revoke all on function public.internal_information_request_assert_scope(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.internal_office_last_activity(p_applicant_id uuid)
 RETURNS timestamp with time zone
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select greatest(
    (select max(e.occurred_at) from public.applicant_office_activity_events e where e.applicant_id = p_applicant_id),
    (select max(greatest(d.uploaded_at, d.verified_at, d.rejected_at))
       from public.applicant_documents d where d.applicant_id = p_applicant_id),
    (select max(ck.checked_at) from public.lohn_document_checks ck where ck.applicant_id = p_applicant_id),
    (select max(r.created_at) from public.applicant_document_reminders r
       where r.applicant_id = p_applicant_id and r.reminder_type = 'office_missing_documents_request'),
    (select max(ir.answered_at) from public.applicant_information_requests ir where ir.applicant_id = p_applicant_id),
    (select max(c.created_at) from public.applicant_change_events c
       where c.applicant_id = p_applicant_id and c.actor_role in ('office', 'admin')),
    (select max(ev.created_at) from public.applicant_archive_events ev
       where ev.applicant_id = p_applicant_id and ev.event_type in ('restored', 'reactivated')),
    -- Office manually reconciled a document export: the resolution of an earlier
    -- unresolved export is Office work and restarts the clock, so an old success
    -- can never make the applicant immediately due once it is resolved.
    (select max(de.reconciliation_resolved_at)
       from public.applicant_zvoove_document_exports de
       join public.applicant_zvoove_export_attempts t on t.id = de.export_attempt_id
       where t.applicant_id = p_applicant_id)
  );
$function$;

revoke all on function public.internal_office_last_activity(uuid) from public, anon, authenticated, service_role;

drop function public.internal_staff_authorize(uuid, text, uuid);

CREATE FUNCTION public.internal_staff_authorize(p_actor_user_id uuid, p_actor_role text, p_applicant_id uuid, p_office_branch public.branch_enum DEFAULT NULL::public.branch_enum)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_name text;
  v_branch public.branch_enum;
begin
  if p_actor_user_id is null or p_applicant_id is null or p_actor_role is null then
    raise exception 'actor, role and applicant are required' using errcode = 'P0004';
  end if;

  if p_actor_role = 'office' then
    -- Office portal: an Office user works in the assigned branch; an Administrator has none and must pass
    -- the selected one. A deactivated account is treated like an unknown one.
    select u.full_name, coalesce(p_office_branch, u.branch) into v_name, v_branch
    from public.office_users u
    where u.id = p_actor_user_id and u.deactivated_at is null;
  elsif p_actor_role = 'lohn' then
    select u.full_name, u.branch into v_name, v_branch
    from public.lohn_users u
    where u.id = p_actor_user_id;
  else
    raise exception 'invalid actor role' using errcode = 'P0004';
  end if;

  if not found then
    raise exception 'actor is not authorized' using errcode = '42501';
  end if;

  if p_actor_role = 'office' then
    if v_branch is null then
      raise exception 'a branch is required' using errcode = '42501';
    end if;
    if not public.internal_office_actor_in_branch(p_actor_user_id, v_branch) then
      raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
    end if;
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = v_branch
      and (
        p_actor_role = 'office'
        or (
          a.status <> 'archived'
          and exists (
            select 1 from public.applicant_office_workflow w
            where w.applicant_id = a.id and w.status = 'exported'
          )
        )
      )
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  return v_name;
end;
$function$;

revoke all on function public.internal_staff_authorize(uuid, text, uuid, public.branch_enum) from public, anon, authenticated, service_role;

create or replace function public.office_archive_applicant(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reason text := nullif(btrim(p_reason), '');
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  if length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if public.internal_applicant_exported_to_lohn(p_applicant_id) then
    outcome := 'exported_to_lohn';
    return next;
    return;
  end if;

  outcome := public.internal_archive_applicant(p_applicant_id, 'manual', p_office_user_id, v_reason);
  return next;
end;
$$;

revoke all on function public.office_archive_applicant(uuid, uuid, public.branch_enum, text) from public, anon, authenticated, service_role;
grant execute on function public.office_archive_applicant(uuid, uuid, public.branch_enum, text) to service_role;

CREATE OR REPLACE FUNCTION public.office_claim_invitation_reminder(p_inbound_candidate_id uuid, p_office_user_id uuid, p_office_branch branch_enum, p_token_hash text, p_fresh_expires_at timestamp with time zone)
 RETURNS TABLE(outcome text, reminder_id uuid, variant text, recipient_email text, first_name text, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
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

  if exists (
    select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = v_applicant_id
  ) then
    outcome := 'not_eligible';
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
$function$;

revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamp with time zone) from public, anon, authenticated, service_role;
grant execute on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamp with time zone) to service_role;

CREATE OR REPLACE FUNCTION public.office_complete_document_requirement(p_applicant_id uuid, p_requirement_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
  end if;

  -- Holds the account row until this action commits, so a deactivation cannot slip in between the checks
  -- below and the write: it either committed first (and is seen here) or waits for this action.
  perform 1 from public.office_users u where u.id = p_office_user_id for share;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  -- Administrators only (ADM-01).
  if not public.internal_office_actor_is_admin(p_office_user_id) then
    raise exception 'administrator required' using errcode = '42501';
  end if;

  -- Serializes concurrent completions of the same requirement.
  perform 1
  from public.applicant_document_requirements r
  join public.applicants a on a.id = r.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  where r.id = p_requirement_id
    and r.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of r;

  if not found then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  if public.internal_requirement_manually_closed(p_requirement_id) then
    outcome := 'already_completed';
    return next;
    return;
  end if;

  -- Same definition as the list: missing (never uploaded) or waiting (requested /
  -- rejected, replacement not received). 'submitted' (awaiting review) and everything
  -- the list does not show is refused.
  if not exists (
    select 1
    from public.internal_office_document_issue_rows(p_office_branch, array[p_applicant_id], true) i
    where i.requirement_id = p_requirement_id
      and i.state in ('missing', 'waiting')
  ) then
    raise exception 'requirement is not an outstanding document' using errcode = 'P0003';
  end if;

  -- Role and name come from the account, the branch is the one just compared with the applicant's.
  insert into public.applicant_document_requirement_completions
    (requirement_id, applicant_id, completed_by, actor_role, actor_name, branch)
  select p_requirement_id, p_applicant_id, u.id, u.role, u.full_name, p_office_branch
  from public.office_users u
  where u.id = p_office_user_id;

  outcome := 'completed';
  return next;
end;
$function$;

revoke all on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_correct_applicant_email(p_inbound_candidate_id uuid, p_email text, p_office_user_id uuid DEFAULT NULL::uuid, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(outcome text, invitation_was_sent boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_email text;
  v_inbound_status text;
  v_applicant_id uuid;
  v_previous_email text;
  v_applicant_status public.applicant_status_enum;
  v_resume_token_id uuid;
  v_current_step integer;
  v_invitation_id uuid;
  v_invitation_status text;
  v_constraint_name text;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  v_email := lower(btrim(coalesce(p_email, '')));
  if length(v_email) < 3 or length(v_email) > 254
    or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'invalid email' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  -- Serializes two corrections racing for the same address (same lock
  -- key as office_correct_zvoove_inbound_email, so both paths serialize).
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('zvoove_inbound_email_correction:' || v_email, 0)
  );

  select zic.status, zic.applicant_id into v_inbound_status, v_applicant_id
  from public.zvoove_inbound_candidates zic
  left join public.applicant_profiles p on p.applicant_id = zic.applicant_id
  left join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id
    and case
      when zic.applicant_id is not null then p.branch = p_office_branch
      else zob.branch = p_office_branch
    end
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_inbound_status <> 'imported' or v_applicant_id is null then
    outcome := 'not_correctable';
    invitation_was_sent := false;
    return next;
    return;
  end if;

  select lower(btrim(a.email)), a.status, a.resume_token_id, a.current_step
  into v_previous_email, v_applicant_status, v_resume_token_id, v_current_step
  from public.applicants a
  where a.id = v_applicant_id
  for update;

  select ai.id, ai.status into v_invitation_id, v_invitation_status
  from public.applicant_invitations ai
  where ai.zvoove_inbound_candidate_id = p_inbound_candidate_id
  for update;

  invitation_was_sent := coalesce(v_invitation_status = 'sent', false);

  if v_applicant_status <> 'in_progress' or v_resume_token_id is not null or v_current_step > 1 then
    outcome := 'onboarding_started';
    return next;
    return;
  end if;

  if v_invitation_status = 'claimed' then
    outcome := 'invitation_in_flight';
    return next;
    return;
  end if;

  if v_previous_email = v_email then
    outcome := 'unchanged';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicants a
    where lower(btrim(a.email)) = v_email and a.id <> v_applicant_id
  ) or exists (
    select 1
    from public.zvoove_inbound_email_corrections c
    join public.zvoove_inbound_candidates other on other.id = c.zvoove_inbound_candidate_id
    where c.email = v_email
      and c.correction_kind = 'inbound_missing_email'
      and other.status <> 'imported'
      and not exists (
        select 1 from public.zvoove_inbound_email_corrections newer
        where newer.zvoove_inbound_candidate_id = c.zvoove_inbound_candidate_id
          and newer.correction_kind = 'inbound_missing_email'
          and (newer.created_at, newer.id) > (c.created_at, c.id)
      )
  ) then
    outcome := 'email_in_use';
    return next;
    return;
  end if;

  begin
    update public.applicants
    set email = v_email
    where id = v_applicant_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      if v_constraint_name = 'applicants_email_normalized_key' then
        outcome := 'email_in_use';
        return next;
        return;
      end if;
      raise;
  end;

  -- Any link already delivered to the previous address stops working.
  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.applicant_id = v_applicant_id
    and applicant_recovery_tokens.consumed_at is null;

  if v_invitation_status = 'blocked_data' then
    update public.applicant_invitations
    set status = 'pending', claim_token = null, claimed_at = null
    where id = v_invitation_id;
  end if;

  insert into public.zvoove_inbound_email_corrections (
    zvoove_inbound_candidate_id, email, corrected_by, correction_kind, applicant_id, previous_email
  ) values (
    p_inbound_candidate_id, v_email, p_office_user_id, 'applicant_email', v_applicant_id, v_previous_email
  );

  outcome := 'recorded';
  return next;
end;
$function$;

revoke all on function public.office_correct_applicant_email(uuid, text, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_correct_applicant_email(uuid, text, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_correct_zvoove_inbound_email(p_inbound_candidate_id uuid, p_email text, p_office_user_id uuid DEFAULT NULL::uuid, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_email text;
  v_status text;
  v_current_email text;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  v_email := lower(btrim(coalesce(p_email, '')));
  if length(v_email) < 3 or length(v_email) > 254
    or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'invalid email' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('zvoove_inbound_email_correction:' || v_email, 0)
  );

  select zic.status into v_status
  from public.zvoove_inbound_candidates zic
  join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id
    and zob.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_status <> 'email_missing' then
    outcome := 'not_correctable';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicants a
    where lower(btrim(a.email)) = v_email
  ) then
    outcome := 'email_in_use';
    return next;
    return;
  end if;

  -- Another candidate's *effective* (newest) correction still waiting
  -- for import. A superseded correction no longer claims its address.
  if exists (
    select 1
    from public.zvoove_inbound_email_corrections c
    join public.zvoove_inbound_candidates other on other.id = c.zvoove_inbound_candidate_id
    where c.email = v_email
      and c.correction_kind = 'inbound_missing_email'
      and c.zvoove_inbound_candidate_id <> p_inbound_candidate_id
      and other.status <> 'imported'
      and not exists (
        select 1 from public.zvoove_inbound_email_corrections newer
        where newer.zvoove_inbound_candidate_id = c.zvoove_inbound_candidate_id
          and newer.correction_kind = 'inbound_missing_email'
          and (newer.created_at, newer.id) > (c.created_at, c.id)
      )
  ) then
    outcome := 'email_in_use';
    return next;
    return;
  end if;

  select c.email into v_current_email
  from public.zvoove_inbound_email_corrections c
  where c.zvoove_inbound_candidate_id = p_inbound_candidate_id
    and c.correction_kind = 'inbound_missing_email'
  order by c.created_at desc, c.id desc
  limit 1;

  if v_current_email is distinct from v_email then
    insert into public.zvoove_inbound_email_corrections (zvoove_inbound_candidate_id, email, corrected_by)
    values (p_inbound_candidate_id, v_email, p_office_user_id);
  end if;

  outcome := 'recorded';
  return next;
end;
$function$;

revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_dismiss_zvoove_inbound_candidate(p_inbound_candidate_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status text;
begin
  if p_inbound_candidate_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  select zic.status into v_status
  from public.zvoove_inbound_candidates zic
  join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id and zob.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_status = 'awaiting_release' then
    -- Terminal. The row is kept (never deleted) so discovery keeps
    -- recognizing the id and never re-imports it.
    update public.zvoove_inbound_candidates
    set status = 'dismissed', dismissed_at = now(), dismissed_by = p_office_user_id,
        claim_token = null, claimed_at = null
    where id = p_inbound_candidate_id;
    outcome := 'dismissed';
  elsif v_status = 'dismissed' then
    outcome := 'already_dismissed';
  else
    outcome := 'not_dismissible';
  end if;

  return next;
end;
$function$;

revoke all on function public.office_dismiss_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_dismiss_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_get_belehrung_invitation_targets(p_applicant_ids uuid[], p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(applicant_id uuid, first_name text, last_name text, personalnummer text, recipient_email text, email_overridden boolean, eligibility text, is_historical boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
begin
  if p_applicant_ids is null or p_office_user_id is null or p_office_branch is null
     or coalesce(array_length(p_applicant_ids, 1), 0) not between 1 and 100 then
    raise exception 'between 1 and 100 applicants, office user and branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  return query
  select e.applicant_id, p.first_name, p.last_name, e.personalnummer,
         chk.recipient_email,
         exists (select 1 from public.belehrung_invitation_emails o where o.applicant_id = e.applicant_id),
         chk.outcome,
         public.internal_belehrung_is_historical(e.exported_at)
  from public.internal_belehrung_confirmed_exports(p_office_branch) e
  join public.applicant_profiles p on p.applicant_id = e.applicant_id
  cross join lateral public.internal_belehrung_send_check(e.applicant_id, 'initial') chk
  where e.applicant_id = any (p_applicant_ids)
  order by p.last_name, p.first_name, e.applicant_id;
end;
$function$;

revoke all on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_list_belehrung_automatic_exceptions(p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_office_user_id is null or p_office_branch is null then
    raise exception 'office user and office branch are required' using errcode = 'P0004';
  end if;
  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  return coalesce((
    select jsonb_agg(x.item order by x.first_export_at, x.applicant_id)
    from (
      select c.applicant_id, c.first_export_at,
             jsonb_build_object(
               'applicant_id', c.applicant_id,
               'first_name', p.first_name,
               'last_name', p.last_name,
               'reason', c.reason,
               'failed_attempts', c.failed_attempts,
               'first_export_at', c.first_export_at
             ) as item
      from public.internal_belehrung_auto_initial_candidates() c
      join public.applicant_profiles p on p.applicant_id = c.applicant_id
      where c.branch = p_office_branch
        and c.reason in ('no_verified_link', 'partial_export_only', 'missing_email', 'invalid_email', 'send_failed_exhausted')
      order by c.first_export_at, c.applicant_id
      limit 200
    ) x
  ), '[]'::jsonb);
end;
$function$;

revoke all on function public.office_list_belehrung_automatic_exceptions(uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_list_belehrung_automatic_exceptions(uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_record_applicant_export(p_applicant_id uuid, p_office_user_id uuid, p_generated_filename text, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(export_version integer, generated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status public.office_workflow_status_enum;
  v_trimmed_filename text;
  v_next_version integer;
  v_generated_at timestamptz;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'workflow not found' using errcode = 'P0002';
  end if;

  v_trimmed_filename := btrim(p_generated_filename);
  if v_trimmed_filename is null or v_trimmed_filename = '' then
    raise exception 'generated filename is required' using errcode = 'P0004';
  end if;
  if char_length(v_trimmed_filename) > 255 then
    raise exception 'generated filename is too long' using errcode = 'P0004';
  end if;

  select w.status into v_status
  from public.applicant_office_workflow w
  join public.applicant_profiles p on p.applicant_id = w.applicant_id
  where w.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of w;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status not in ('export_ready', 'exported') then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  select coalesce(max(h.export_version), 0) + 1 into v_next_version
  from public.applicant_export_history h
  where h.applicant_id = p_applicant_id;

  insert into public.applicant_export_history
    (applicant_id, generated_by, generated_filename, export_version)
  values
    (p_applicant_id, p_office_user_id, v_trimmed_filename, v_next_version)
  returning applicant_export_history.generated_at into v_generated_at;

  -- Ticket T9.4: the export_ready -> exported transition (and its
  -- applicant_workflow_events entry) that used to happen here has been
  -- removed entirely. The ZIP/document bundle is now a workflow-neutral
  -- download for both export_ready and exported applicants (the
  -- eligibility check above is unchanged) — only a confirmed Zvoove
  -- structured-data export (zvoove_export_finalize_attempt, below) may
  -- ever move an applicant into exported now.

  return query select v_next_version, v_generated_at;
end;
$function$;

revoke all on function public.office_record_applicant_export(uuid, uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_record_applicant_export(uuid, uuid, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_record_batch_applicant_export(p_applicant_ids uuid[], p_office_user_id uuid, p_generated_filename text, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(applicant_id uuid, export_version integer, generated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_total_count integer;
  v_distinct_count integer;
  v_sorted_ids uuid[];
  v_id uuid;
  v_version integer;
  v_generated_at timestamptz;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'workflow not found' using errcode = 'P0002';
  end if;

  if p_applicant_ids is null or array_length(p_applicant_ids, 1) is null then
    raise exception 'applicant id list is required' using errcode = 'P0004';
  end if;

  if exists (select 1 from unnest(p_applicant_ids) as x where x is null) then
    raise exception 'applicant id list must not contain null values' using errcode = 'P0004';
  end if;

  select count(x), count(distinct x), array_agg(x order by x)
    into v_total_count, v_distinct_count, v_sorted_ids
  from unnest(p_applicant_ids) as x;

  if v_distinct_count <> v_total_count then
    raise exception 'applicant id list must not contain duplicates' using errcode = 'P0004';
  end if;

  foreach v_id in array v_sorted_ids
  loop
    select r.export_version, r.generated_at
      into v_version, v_generated_at
    from public.office_record_applicant_export(v_id, p_office_user_id, p_generated_filename, p_office_branch) r;

    applicant_id := v_id;
    export_version := v_version;
    generated_at := v_generated_at;
    return next;
  end loop;

  return;
end;
$function$;

revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_reject_applicant_document(p_applicant_id uuid, p_document_id uuid, p_office_user_id uuid, p_rejection_reason text, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status public.document_status_enum;
  v_document_type text;
  v_trimmed_reason text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'document not found' using errcode = 'P0002';
  end if;

  select d.status, d.document_type into v_status, v_document_type
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is historical only: it can
  -- still be opened, but never verified or rejected again.
  if v_status <> 'uploaded' or public.is_retired_document_type(v_document_type) then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required'
      using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long'
      using errcode = 'P0004';
  end if;

  update public.applicant_documents
  set
    status = 'rejected',
    rejected_at = now(),
    rejection_reason = v_trimmed_reason,
    rejected_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$function$;

revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_reject_document_and_request_replacement(p_applicant_id uuid, p_document_id uuid, p_office_user_id uuid, p_rejection_reason text, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(reminder_id uuid, recipient_email text, document_type text, rejection_reason text, should_notify boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status public.document_status_enum;
  v_document_type text;
  v_stored_reason text;
  v_trimmed_reason text;
  v_applicant_status public.applicant_status_enum;
  v_applicant_email text;
  v_new_id uuid;
  v_claim record;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'document not found' using errcode = 'P0002';
  end if;

  -- Row lock: a concurrent call for the same document waits here and then
  -- sees this call's committed result (status 'rejected') as a replay.
  select d.status, d.document_type, d.rejection_reason
    into v_status, v_document_type, v_stored_reason
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of d;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status = 'rejected' then
    -- Replay of a rejection that already carries a notification (browser
    -- retry, double click, server-action retry). A rejection that predates
    -- this feature has no notification row and stays a stale-state error.
    select c.reminder_id, c.recipient_email, c.should_notify
      into v_claim
    from public.internal_reclaim_rejection_notification(p_document_id) c;

    if v_claim.reminder_id is null then
      raise exception 'document is not in a reviewable state'
        using errcode = 'P0003';
    end if;

    reminder_id := v_claim.reminder_id;
    recipient_email := v_claim.recipient_email;
    document_type := v_document_type;
    rejection_reason := v_stored_reason;
    should_notify := v_claim.should_notify;
    return next;
    return;
  end if;

  if v_status <> 'uploaded' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required'
      using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long'
      using errcode = 'P0004';
  end if;

  update public.applicant_documents
  set
    status = 'rejected',
    rejected_at = now(),
    rejection_reason = v_trimmed_reason,
    rejected_by = p_office_user_id
  where id = p_document_id;

  document_type := v_document_type;
  rejection_reason := v_trimmed_reason;

  select a.status, lower(btrim(a.email))
    into v_applicant_status, v_applicant_email
  from public.applicants a
  where a.id = p_applicant_id;

  -- Only an applicant who can still act on the request is notified and
  -- granted access (completed/archived applicants cannot upload; the
  -- rejection itself stands either way).
  if v_applicant_status in ('in_progress', 'submitted')
     and v_applicant_email is not null and v_applicant_email <> '' then
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, status, recipient_email,
      missing_document_types, rejected_document_id
    )
    values (
      p_applicant_id, p_office_user_id, 'office_missing_documents_request', 'claimed',
      v_applicant_email, array[v_document_type], p_document_id
    )
    returning id into v_new_id;

    reminder_id := v_new_id;
    recipient_email := v_applicant_email;
    should_notify := true;
  else
    reminder_id := null;
    recipient_email := null;
    should_notify := false;
  end if;

  return next;
end;
$function$;

revoke all on function public.office_reject_document_and_request_replacement(uuid, uuid, uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_reject_document_and_request_replacement(uuid, uuid, uuid, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_release_zvoove_inbound_candidate(p_inbound_candidate_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status text;
  v_released_at timestamptz;
begin
  if p_inbound_candidate_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  select zic.status, zic.released_at into v_status, v_released_at
  from public.zvoove_inbound_candidates zic
  join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id and zob.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_status = 'awaiting_release' then
    -- Back into the ordinary pipeline: the normal claim, validation,
    -- identity-conflict protection and import still all apply.
    update public.zvoove_inbound_candidates
    set status = 'discovered', released_at = now(), released_by = p_office_user_id,
        claim_token = null, claimed_at = null
    where id = p_inbound_candidate_id;
    outcome := 'released';
  elsif v_status = 'dismissed' then
    outcome := 'dismissed';
  elsif v_released_at is not null then
    outcome := 'already_released';
  else
    outcome := 'not_releasable';
  end if;

  return next;
end;
$function$;

revoke all on function public.office_release_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_release_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_request_zvoove_invitation_resend(p_inbound_candidate_id uuid, p_office_user_id uuid DEFAULT NULL::uuid, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(applicant_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_applicant_id uuid;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  select zic.applicant_id into v_applicant_id
  from public.zvoove_inbound_candidates zic
  join public.applicant_profiles p on p.applicant_id = zic.applicant_id
  where zic.id = p_inbound_candidate_id
    and zic.status = 'imported'
    and p.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  update public.applicant_invitations ai
  set
    status = 'pending',
    claim_token = null,
    claimed_at = null,
    resend_requested_at = now(),
    resend_requested_by = p_office_user_id
  from public.applicants a
  where ai.zvoove_inbound_candidate_id = p_inbound_candidate_id
    and a.id = ai.applicant_id
    and ai.status = 'sent'
    and a.status = 'in_progress'
    and a.resume_token_id is null
    and a.current_step = 1
    and exists (
      select 1 from public.zvoove_inbound_email_corrections c
      where c.applicant_id = a.id
        and c.correction_kind = 'applicant_email'
        and c.created_at > ai.sent_at
    );

  if found then
    applicant_id := v_applicant_id;
    return next;
  end if;
end;
$function$;

revoke all on function public.office_request_zvoove_invitation_resend(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_request_zvoove_invitation_resend(uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_resolve_retention_review(p_applicant_id uuid, p_office_user_id uuid, p_office_branch branch_enum, p_note text)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_note text := nullif(btrim(p_note), '');
  v_period timestamptz;
  v_snapshot jsonb;
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;
  if v_note is null then
    raise exception 'a note is required' using errcode = 'P0004';
  end if;
  if length(v_note) > 500 then
    raise exception 'note too long' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select ar.archived_at into v_period from public.applicant_archives ar where ar.applicant_id = p_applicant_id;
  if v_period is null then
    outcome := 'not_archived';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicant_retention_reviews r
    where r.applicant_id = p_applicant_id and r.period_archived_at = v_period and r.status = 'resolved'
  ) then
    outcome := 'already_resolved';
    return next;
    return;
  end if;

  if not public.internal_retention_review_outstanding(p_applicant_id) then
    outcome := 'not_outstanding';
    return next;
    return;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'source', i.source, 'document_type', i.document_type, 'state', i.state, 'reason', i.reason)
           order by i.source, i.document_type), '[]'::jsonb)
    into v_snapshot
  from public.internal_office_open_issues(array[p_applicant_id], true) i;

  insert into public.applicant_retention_reviews as r
    (applicant_id, period_archived_at, status, issues_snapshot, resolution_kind, resolved_by, resolved_at, resolution_note, closed_at)
  values
    (p_applicant_id, v_period, 'resolved', v_snapshot, 'office', p_office_user_id, now(), v_note, now())
  on conflict (applicant_id, period_archived_at) do update
    set status = 'resolved', issues_snapshot = excluded.issues_snapshot, resolution_kind = 'office',
        resolved_by = excluded.resolved_by, resolved_at = excluded.resolved_at,
        resolution_note = excluded.resolution_note, closed_at = excluded.closed_at
    where r.status = 'open';

  -- only the system hold of THIS review; legal holds are never touched
  update public.applicant_retention_holds h
  set released_at = now(), released_by = p_office_user_id
  where h.applicant_id = p_applicant_id
    and h.kind = 'retention_review'
    and h.period_archived_at = v_period
    and h.released_at is null;

  outcome := 'resolved';
  return next;
end;
$function$;

revoke all on function public.office_resolve_retention_review(uuid, uuid, public.branch_enum, text) from public, anon, authenticated, service_role;
grant execute on function public.office_resolve_retention_review(uuid, uuid, public.branch_enum, text) to service_role;

CREATE OR REPLACE FUNCTION public.office_restore_applicant(p_applicant_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_period timestamptz;
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  v_period := public.internal_close_archive_period(p_applicant_id, 'restored', p_office_user_id, null);

  if v_period is null then
    outcome := 'not_archived';
    return next;
    return;
  end if;

  insert into public.applicant_office_activity_events (applicant_id, event_type, actor, source_table)
  values (p_applicant_id, 'restored', p_office_user_id, 'applicant_archive_events');

  outcome := 'restored';
  return next;
end;
$function$;

revoke all on function public.office_restore_applicant(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_restore_applicant(uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_set_applicant_operational_outcome(p_applicant_id uuid, p_outcome text, p_reason text, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status public.applicant_status_enum;
  v_reason text := nullif(btrim(p_reason), '');
  v_existing text;
  v_exported boolean;
  v_in_flight boolean;
  v_imported boolean;
begin
  if p_applicant_id is null or p_outcome is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, outcome, office user and office branch are required' using errcode = 'P0004';
  end if;
  if p_outcome not in ('nicht_angetreten', 'manuell_erledigt') then
    raise exception 'unsupported outcome' using errcode = 'P0004';
  end if;
  if v_reason is not null and length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select a.status into v_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;

  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select o.outcome into v_existing
  from public.applicant_operational_outcomes o
  where o.applicant_id = p_applicant_id;

  if v_existing is not null then
    outcome := case when v_existing = p_outcome then 'already_set' else 'outcome_conflict' end;
    return next;
    return;
  end if;

  if v_status = 'archived'
    or exists (select 1 from public.applicant_archives ar where ar.applicant_id = p_applicant_id)
    or exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = p_applicant_id)
  then
    outcome := 'not_eligible';
    return next;
    return;
  end if;

  select s.exported, s.in_flight into v_exported, v_in_flight
  from public.internal_applicant_export_state(p_applicant_id) s;

  if v_in_flight then
    outcome := 'export_in_flight';
    return next;
    return;
  end if;

  if p_outcome = 'nicht_angetreten' then
    if v_status not in ('submitted', 'completed') then
      outcome := 'not_eligible';
      return next;
      return;
    end if;
  else
    v_imported := exists (
      select 1 from public.zvoove_inbound_candidates zic where zic.applicant_id = p_applicant_id
    );
    if not v_imported or v_exported then
      outcome := 'not_eligible';
      return next;
      return;
    end if;
  end if;

  insert into public.applicant_operational_outcomes (applicant_id, outcome, reason, decided_by)
  values (p_applicant_id, p_outcome, v_reason, p_office_user_id);

  insert into public.applicant_operational_events (applicant_id, event_type, outcome, reason, actor)
  values (p_applicant_id, 'outcome_set', p_outcome, v_reason, p_office_user_id);

  outcome := 'set';
  return next;
end;
$function$;

revoke all on function public.office_set_applicant_operational_outcome(uuid, text, text, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_set_applicant_operational_outcome(uuid, text, text, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_set_document_not_required(p_applicant_id uuid, p_requirement_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_inserted_rows integer;
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
  end if;

  -- Holds the account row until this action commits, so a deactivation cannot slip in between the checks
  -- below and the write: it either committed first (and is seen here) or waits for this action.
  perform 1 from public.office_users u where u.id = p_office_user_id for share;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  -- Administrators only (ADM-01).
  if not public.internal_office_actor_is_admin(p_office_user_id) then
    raise exception 'administrator required' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements r on r.applicant_id = a.id
    where a.id = p_applicant_id
      and r.id = p_requirement_id
      and p.branch = p_office_branch
  ) then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  -- Role and name come from the account, the branch is the one just compared with the applicant's.
  insert into public.applicant_document_requirement_waivers
    (requirement_id, applicant_id, waived_by, actor_role, actor_name, branch)
  select p_requirement_id, p_applicant_id, u.id, u.role, u.full_name, p_office_branch
  from public.office_users u
  where u.id = p_office_user_id
  on conflict (requirement_id) do nothing;
  get diagnostics v_inserted_rows = row_count;

  outcome := case when v_inserted_rows > 0 then 'marked' else 'already_marked' end;
  return next;
end;
$function$;

revoke all on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_suppress_applicant_onboarding(p_applicant_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text, reminder_in_flight boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status public.applicant_status_enum;
  v_inserted_rows integer;
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select a.status into v_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;

  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  reminder_in_flight := exists (
    select 1 from public.applicant_document_reminders r
    where r.applicant_id = p_applicant_id and r.status = 'claimed'
  );

  if exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = p_applicant_id) then
    outcome := 'already_suppressed';
    return next;
    return;
  end if;

  if v_status <> 'in_progress'
    or exists (select 1 from public.applicant_export_history h where h.applicant_id = p_applicant_id)
    or exists (
      select 1 from public.applicant_zvoove_export_attempts x
      where x.applicant_id = p_applicant_id
        and x.status <> 'failed'
    )
  then
    outcome := 'not_suppressible';
    return next;
    return;
  end if;

  insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_by)
  values (p_applicant_id, p_office_user_id)
  on conflict (applicant_id) do nothing;
  get diagnostics v_inserted_rows = row_count;

  outcome := case when v_inserted_rows > 0 then 'suppressed' else 'already_suppressed' end;
  return next;
end;
$function$;

revoke all on function public.office_suppress_applicant_onboarding(uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_suppress_applicant_onboarding(uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_transition_applicant_workflow(p_applicant_id uuid, p_target_status text, p_office_user_id uuid, p_clarification_reason text DEFAULT NULL::text, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_applicant_status public.applicant_status_enum;
  v_current public.office_workflow_status_enum;
  v_target public.office_workflow_status_enum;
  v_allowed boolean;
  v_trimmed_reason text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if p_target_status not in ('missing_info_requested', 'supplied', 'export_ready') then
    raise exception 'invalid target workflow status' using errcode = 'P0004';
  end if;
  v_target := p_target_status::public.office_workflow_status_enum;

  select a.status into v_applicant_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'submitted' then
    raise exception 'applicant is not in an active review state'
      using errcode = 'P0003';
  end if;

  select status into v_current
  from public.applicant_office_workflow
  where applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  v_allowed :=
    (v_current = 'new' and v_target = 'missing_info_requested')
    or (v_current = 'new' and v_target = 'export_ready')
    or (v_current = 'missing_info_requested' and v_target = 'supplied')
    or (v_current = 'supplied' and v_target = 'missing_info_requested')
    or (v_current = 'supplied' and v_target = 'export_ready');

  if not v_allowed then
    raise exception 'transition from % to % is not allowed', v_current, v_target
      using errcode = 'P0003';
  end if;

  if v_target = 'missing_info_requested' then
    v_trimmed_reason := btrim(p_clarification_reason);
    if v_trimmed_reason is null or v_trimmed_reason = '' then
      raise exception 'clarification reason is required'
        using errcode = 'P0004';
    end if;
    if char_length(v_trimmed_reason) > 2000 then
      raise exception 'clarification reason is too long'
        using errcode = 'P0004';
    end if;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id, clarification_reason = v_trimmed_reason
    where applicant_id = p_applicant_id;
  else
    v_trimmed_reason := null;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id
    where applicant_id = p_applicant_id;
  end if;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, v_current, v_target, p_office_user_id, v_trimmed_reason);

  return p_applicant_id;
end;
$function$;

revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_verify_applicant_document(p_applicant_id uuid, p_document_id uuid, p_office_user_id uuid, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_status public.document_status_enum;
  v_document_type text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'document not found' using errcode = 'P0002';
  end if;

  -- Filtering by id, applicant_id, and branch in the same query means a
  -- document that exists but belongs to another applicant (or another
  -- branch) is indistinguishable from one that doesn't exist at all —
  -- same ownership-oracle avoidance already used throughout this
  -- project (see lib/applicants/document-service.ts's
  -- loadOwnedDocumentRow).
  select d.status, d.document_type into v_status, v_document_type
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is historical only: it can
  -- still be opened, but never verified or rejected again.
  if v_status <> 'uploaded' or public.is_retired_document_type(v_document_type) then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'verified',
    verified_at = now(),
    reviewed_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$function$;

revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) to service_role;

drop function public.staff_get_applicant_edit_state(uuid, text, uuid);

CREATE FUNCTION public.staff_get_applicant_edit_state(p_actor_user_id uuid, p_actor_role text, p_applicant_id uuid, p_office_branch public.branch_enum DEFAULT NULL::public.branch_enum)
 RETURNS TABLE(can_edit boolean, block_reason text, version timestamp with time zone, last_completed_at timestamp with time zone, lohn_changed_after_completion boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_reason text;
  v_version timestamptz;
  v_completed timestamptz;
begin
  perform public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch);

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);

  select p.updated_at into v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  select max(c.completed_at) into v_completed
  from public.lohn_review_completions c
  where c.applicant_id = p_applicant_id;

  can_edit := v_reason is null;
  block_reason := v_reason;
  version := v_version;
  last_completed_at := v_completed;
  -- Derived from timestamps only: a Lohn correction newer than the latest
  -- completion. No completion, no indication.
  lohn_changed_after_completion := v_completed is not null and exists (
    select 1 from public.applicant_change_events e
    where e.applicant_id = p_applicant_id
      and e.actor_role = 'lohn'
      and e.created_at > v_completed
  );
  return next;
end;
$function$;

revoke all on function public.staff_get_applicant_edit_state(uuid, text, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.staff_get_applicant_edit_state(uuid, text, uuid, public.branch_enum) to service_role;

drop function public.staff_get_applicant_section(uuid, text, uuid, text);

CREATE FUNCTION public.staff_get_applicant_section(p_actor_user_id uuid, p_actor_role text, p_applicant_id uuid, p_section text, p_office_branch public.branch_enum DEFAULT NULL::public.branch_enum)
 RETURNS TABLE(can_edit boolean, block_reason text, version timestamp with time zone, "values" jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_keys text[] := public.internal_staff_section_keys(p_section);
  v_reason text;
  v_row jsonb;
  v_version timestamptz;
begin
  perform public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch);

  if v_keys is null then
    raise exception 'invalid section' using errcode = 'P0004', hint = 'unknown_section';
  end if;

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);

  select to_jsonb(p), p.updated_at into v_row, v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  can_edit := v_reason is null;
  block_reason := v_reason;
  version := v_version;
  "values" := case when v_reason is null then (
    select coalesce(jsonb_object_agg(k, v_row -> k), '{}'::jsonb) from unnest(v_keys) as k
  ) end;
  return next;
end;
$function$;

revoke all on function public.staff_get_applicant_section(uuid, text, uuid, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.staff_get_applicant_section(uuid, text, uuid, text, public.branch_enum) to service_role;

drop function public.staff_list_applicant_changes(uuid, text, uuid);

CREATE FUNCTION public.staff_list_applicant_changes(p_actor_user_id uuid, p_actor_role text, p_applicant_id uuid, p_office_branch public.branch_enum DEFAULT NULL::public.branch_enum)
 RETURNS TABLE(event_id uuid, created_at timestamp with time zone, actor_name text, actor_role text, fields jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch);

  return query
  select
    e.id,
    e.created_at,
    e.actor_name,
    e.actor_role,
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'field_key', f.field_key,
            'previous_value', f.previous_value,
            'new_value', f.new_value,
            'redaction', f.redaction
          )
          order by f.ordinal
        )
        from public.applicant_change_event_fields f
        where f.event_id = e.id
      ),
      '[]'::jsonb
    )
  from public.applicant_change_events e
  where e.applicant_id = p_applicant_id
  order by e.created_at desc, e.id desc;
end;
$function$;

revoke all on function public.staff_list_applicant_changes(uuid, text, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.staff_list_applicant_changes(uuid, text, uuid, public.branch_enum) to service_role;

drop function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamp with time zone, text, text, text, text, text);

CREATE FUNCTION public.staff_update_applicant_profile(p_actor_user_id uuid, p_actor_role text, p_applicant_id uuid, p_section text, p_values jsonb, p_expected_version timestamp with time zone, p_bank_code text DEFAULT NULL::text, p_bank_name text DEFAULT NULL::text, p_bic text DEFAULT NULL::text, p_bank_lookup_status text DEFAULT NULL::text, p_bank_directory_version text DEFAULT NULL::text, p_office_branch public.branch_enum DEFAULT NULL::public.branch_enum)
 RETURNS TABLE(outcome text, block_reason text, event_id uuid, changed_fields text[], version timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_actor_name text;
  v_keys text[];
  v_reason text;
  v_version timestamptz;
  v_old jsonb;
  v_new jsonb;
  v_changed text[];
  v_event_id uuid;
  v_today date := public.internal_berlin_today();
  v_year integer := extract(year from public.internal_berlin_today())::integer;
  v_window_start date := public.internal_prior_agency_window_start(public.internal_berlin_today());
  v_is_eu boolean;
  v_t text;
  v_country text;

  -- employment scratch
  v_status text;
  v_has_secondary boolean;
  v_secondary_type text;
  v_had_agency boolean;
  v_had_short boolean;
  v_tax_other boolean;
  v_short_days integer;
  v_short_year integer;
  v_prior_from date;
  v_prior_to date;
  v_desired date;
begin
  v_actor_name := public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch);

  if p_section is null or p_values is null or pg_catalog.jsonb_typeof(p_values) <> 'object'
    or p_expected_version is null then
    raise exception 'invalid request' using errcode = 'P0004';
  end if;

  -- BANK-02: a server-derived bank identification can only accompany the bank section.
  if p_bank_lookup_status is not null and p_section <> 'bank' then
    raise exception 'invalid request' using errcode = 'P0004', hint = 'identification_not_applicable';
  end if;

  v_keys := public.internal_staff_section_keys(p_section);

  if v_keys is null then
    raise exception 'invalid section' using errcode = 'P0004', hint = 'unknown_section';
  end if;

  -- Explicit allow-list: unknown or system keys are rejected, never ignored,
  -- and every key of the section must be present (whole-section saves).
  if exists (
    select 1 from pg_catalog.jsonb_object_keys(p_values) as k where k <> all (v_keys)
  ) then
    raise exception 'unknown key' using errcode = 'P0004', hint = 'unknown_key';
  end if;
  -- The Steuer-ID answer key is optional for an older application build that only knows tax_id; when it
  -- is omitted the stored answer is kept (see the 'tax' branch below).
  if exists (select 1 from unnest(v_keys) as k where not (p_values ? k) and k <> 'tax_id_provided_to_other_employer') then
    raise exception 'missing key' using errcode = 'P0004', hint = 'missing_key';
  end if;

  -- Locks: profile -> (Office) zvoove_links -> workflow. See the header.
  select p.updated_at, p.is_eu_citizen into v_version, v_is_eu
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  if p_actor_role = 'office' then
    perform 1 from public.zvoove_links l where l.applicant_id = p_applicant_id for update;
  end if;

  perform 1 from public.applicant_office_workflow w where w.applicant_id = p_applicant_id for share;

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);
  if v_reason = 'not_exported' then
    -- Lohn, pre-export: not part of the Lohn population.
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;
  if v_reason is not null then
    outcome := 'blocked';
    block_reason := v_reason;
    version := v_version;
    return next;
    return;
  end if;

  if v_version is distinct from p_expected_version then
    outcome := 'conflict';
    version := v_version;
    return next;
    return;
  end if;

  select to_jsonb(p) into v_old
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  -- ---------------------------------------------------------------
  -- Phase 1: normalized resulting values (pure, no validation yet)
  -- ---------------------------------------------------------------
  if p_section = 'personal' then
    v_new := jsonb_build_object(
      'salutation', public.internal_staff_json_text(p_values, 'salutation'),
      'first_name', public.internal_staff_json_text(p_values, 'first_name'),
      'last_name', public.internal_staff_json_text(p_values, 'last_name'),
      'date_of_birth', public.internal_staff_json_date(p_values, 'date_of_birth'),
      'place_of_birth', public.internal_staff_json_text(p_values, 'place_of_birth'),
      'country_of_birth', public.internal_staff_json_text(p_values, 'country_of_birth'),
      'gender', public.internal_staff_json_text(p_values, 'gender'),
      'marital_status', public.internal_staff_json_text(p_values, 'marital_status')
    );
  elsif p_section = 'address' then
    v_new := jsonb_build_object(
      'street', public.internal_staff_json_text(p_values, 'street'),
      'house_number', public.internal_staff_json_text(p_values, 'house_number'),
      'address_addition', public.internal_staff_json_text(p_values, 'address_addition'),
      'postal_code', public.internal_staff_json_text(p_values, 'postal_code'),
      'city', public.internal_staff_json_text(p_values, 'city'),
      'country', public.internal_staff_json_text(p_values, 'country'),
      'contact_phone', public.internal_staff_json_text(p_values, 'contact_phone')
    );
  elsif p_section = 'employment' then
    v_status := public.internal_staff_json_text(p_values, 'current_status');
    v_has_secondary := public.internal_staff_json_bool(p_values, 'has_secondary_employment');
    v_secondary_type := public.internal_staff_json_text(p_values, 'secondary_employment_type');
    v_had_agency := public.internal_staff_json_bool(p_values, 'had_temp_agency_employment_18m');
    v_had_short := public.internal_staff_json_bool(p_values, 'had_short_term_employment_this_year');
    v_short_days := public.internal_staff_json_int(p_values, 'short_term_employment_days');
    v_prior_from := public.internal_staff_json_date(p_values, 'prior_agency_from');
    v_prior_to := public.internal_staff_json_date(p_values, 'prior_agency_to');
    v_desired := public.internal_staff_json_date(p_values, 'desired_start_date');

    v_new := jsonb_build_object(
      'current_status', v_status,
      'other_current_status', case when v_status = 'other'
        then public.internal_staff_json_text(p_values, 'other_current_status') end,
      'desired_start_date', v_desired,
      'has_secondary_employment', v_has_secondary,
      'secondary_employment_type', case when v_has_secondary is true then v_secondary_type end,
      'secondary_employment_other', case when v_has_secondary is true and v_secondary_type = 'other'
        then public.internal_staff_json_text(p_values, 'secondary_employment_other') end,
      'secondary_employer_name', case when v_has_secondary is true and v_secondary_type is not null
        then public.internal_staff_json_text(p_values, 'secondary_employer_name') end,
      'apprenticeship_company_name', case when v_status = 'apprentice'
        then public.internal_staff_json_text(p_values, 'apprenticeship_company_name') end,
      'current_employer_name', case when v_status in ('employed', 'working_student')
        then public.internal_staff_json_text(p_values, 'current_employer_name') end,
      'current_employment_type', case when v_status = 'employed'
        then public.internal_staff_json_text(p_values, 'current_employment_type') end,
      'had_temp_agency_employment_18m', v_had_agency,
      'prior_agency_employer_name', case when v_had_agency is true
        then public.internal_staff_json_text(p_values, 'prior_agency_employer_name') end,
      'prior_agency_from', case when v_had_agency is true then v_prior_from end,
      'prior_agency_to', case when v_had_agency is true then v_prior_to end,
      'prior_agency_client_name', case when v_had_agency is true
        then public.internal_staff_json_text(p_values, 'prior_agency_client_name') end,
      'had_short_term_employment_this_year', v_had_short,
      'short_term_employment_days', case when v_had_short is true then v_short_days end
    );
  elsif p_section = 'bank' then
    v_t := upper(regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'iban'), ''), '\s+', '', 'g'));
    v_new := jsonb_build_object(
      'account_holder', public.internal_staff_json_text(p_values, 'account_holder'),
      'iban', nullif(v_t, '')
    );
  elsif p_section = 'tax' then
    v_t := regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'tax_id'), ''), '\s+', '', 'g');
    v_tax_other := case when p_values ? 'tax_id_provided_to_other_employer'
                        then public.internal_staff_json_bool(p_values, 'tax_id_provided_to_other_employer')
                        else (v_old ->> 'tax_id_provided_to_other_employer')::boolean end;
    v_new := jsonb_build_object(
      'tax_id', nullif(v_t, ''),
      'tax_id_provided_to_other_employer', v_tax_other
    );
  elsif p_section = 'insurance' then
    v_t := upper(regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'social_security_number'), ''), '\s+', '', 'g'));
    v_new := jsonb_build_object(
      'social_security_number', nullif(v_t, ''),
      'insurance_type', public.internal_staff_json_text(p_values, 'insurance_type'),
      'insurance_status', public.internal_staff_json_text(p_values, 'insurance_status'),
      'provider_name', public.internal_staff_json_text(p_values, 'provider_name')
    );
  else
    v_new := jsonb_build_object(
      'residence_permit_valid_until', public.internal_staff_json_date(p_values, 'residence_permit_valid_until'),
      'work_permit_valid_until', public.internal_staff_json_date(p_values, 'work_permit_valid_until')
    );
  end if;

  select coalesce(array_agg(t.k order by t.ord), '{}')
  into v_changed
  from unnest(v_keys) with ordinality as t(k, ord)
  where (v_old -> t.k) is distinct from (v_new -> t.k);

  -- ---------------------------------------------------------------
  -- Phase 2: validation. A value the staff member did not change is
  -- never re-judged (historical / temporal drift); a changed value must
  -- satisfy the same rules the applicant flow enforces.
  -- ---------------------------------------------------------------
  if p_section = 'personal' then
    if 'salutation' = any (v_changed)
      and coalesce((v_new ->> 'salutation') <> all (array['Herr', 'Frau']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'salutation:invalid';
    end if;

    foreach v_t in array array['first_name', 'last_name'] loop
      if v_t = any (v_changed) and (
        (v_new ->> v_t) is null
        or char_length(v_new ->> v_t) > 100
        or (v_new ->> v_t) ~ '[]0-9[:cntrl:]!"#$%&()*+,./:;<=>?@^_`{|}~[\\]'
      ) then
        raise exception 'invalid value' using errcode = 'P0004', hint = v_t || ':invalid';
      end if;
    end loop;

    if 'date_of_birth' = any (v_changed) and (
      (v_new ->> 'date_of_birth') is null
      or (v_new ->> 'date_of_birth')::date > (v_today - interval '16 years')::date
      or (v_new ->> 'date_of_birth')::date < date '1900-01-01'
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'date_of_birth:invalid';
    end if;

    if 'place_of_birth' = any (v_changed) and (
      (v_new ->> 'place_of_birth') is null or char_length(v_new ->> 'place_of_birth') > 100
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'place_of_birth:invalid';
    end if;

    if 'country_of_birth' = any (v_changed) and (
      (v_new ->> 'country_of_birth') is null
      or public.derive_is_eu_citizen_from_nationality(v_new ->> 'country_of_birth') is null
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'country_of_birth:invalid';
    end if;

    if 'gender' = any (v_changed) and coalesce(
      (v_new ->> 'gender') <> all (array['Männlich', 'Weiblich', 'Divers', 'Keine Angabe']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'gender:invalid';
    end if;

    if 'marital_status' = any (v_changed) and coalesce(
      (v_new ->> 'marital_status') <> all (array['Ledig', 'Verheiratet']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'marital_status:invalid';
    end if;

    update public.applicant_profiles
    set
      salutation = v_new ->> 'salutation',
      first_name = v_new ->> 'first_name',
      last_name = v_new ->> 'last_name',
      date_of_birth = (v_new ->> 'date_of_birth')::date,
      place_of_birth = v_new ->> 'place_of_birth',
      country_of_birth = v_new ->> 'country_of_birth',
      gender = v_new ->> 'gender',
      marital_status = v_new ->> 'marital_status'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'address' then
    v_country := v_new ->> 'country';

    foreach v_t in array array['street', 'city'] loop
      if v_t = any (v_changed) and ((v_new ->> v_t) is null or char_length(v_new ->> v_t) > 100) then
        raise exception 'invalid value' using errcode = 'P0004', hint = v_t || ':invalid';
      end if;
    end loop;
    if 'house_number' = any (v_changed) and (
      (v_new ->> 'house_number') is null or char_length(v_new ->> 'house_number') > 20) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'house_number:invalid';
    end if;
    if 'address_addition' = any (v_changed) and char_length(coalesce(v_new ->> 'address_addition', '')) > 100 then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'address_addition:invalid';
    end if;
    if 'country' = any (v_changed) and (
      v_country is null or public.derive_is_eu_citizen_from_nationality(v_country) is null) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'country:invalid';
    end if;
    if (v_changed && array['postal_code', 'country']) and (
      (v_new ->> 'postal_code') is null
      or char_length(v_new ->> 'postal_code') > 12
      or (v_country = 'Deutschland' and (v_new ->> 'postal_code') !~ '^[0-9]{5}$')
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'postal_code:invalid';
    end if;
    if 'contact_phone' = any (v_changed) and (
      (v_new ->> 'contact_phone') is null
      or char_length(v_new ->> 'contact_phone') > 30
      or (v_new ->> 'contact_phone') !~ '^[0-9+()[:space:]-]+$'
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'contact_phone:invalid';
    end if;

    update public.applicant_profiles
    set
      street = v_new ->> 'street',
      house_number = v_new ->> 'house_number',
      address_addition = v_new ->> 'address_addition',
      postal_code = v_new ->> 'postal_code',
      city = v_new ->> 'city',
      country = v_country,
      contact_phone = v_new ->> 'contact_phone'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'employment' then
    if v_status is null or v_status <> all (array[
      'school_student', 'university_student', 'apprentice', 'employed',
      'working_student', 'job_seeking', 'other']) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_status:invalid';
    end if;

    if v_status = 'other' and (v_changed && array['current_status', 'other_current_status']) and (
      (v_new ->> 'other_current_status') is null or char_length(v_new ->> 'other_current_status') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'other_current_status:invalid';
    end if;
    if v_status = 'apprentice' and (v_changed && array['current_status', 'apprenticeship_company_name']) and (
      (v_new ->> 'apprenticeship_company_name') is null
      or char_length(v_new ->> 'apprenticeship_company_name') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'apprenticeship_company_name:invalid';
    end if;
    if v_status in ('employed', 'working_student') and (v_changed && array['current_status', 'current_employer_name'])
      and ((v_new ->> 'current_employer_name') is null or char_length(v_new ->> 'current_employer_name') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_employer_name:invalid';
    end if;
    if v_status = 'employed' and (v_changed && array['current_status', 'current_employment_type'])
      and coalesce((v_new ->> 'current_employment_type') <> all (array['full_time', 'part_time']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_employment_type:invalid';
    end if;

    if 'desired_start_date' = any (v_changed) and v_desired is not null and v_desired < v_today then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'desired_start_date:past';
    end if;

    -- Nebenbeschäftigung. An unanswered historical NULL stays NULL.
    if v_has_secondary is null and 'has_secondary_employment' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'has_secondary_employment:invalid';
    end if;
    if v_has_secondary is true and (v_changed && array[
      'has_secondary_employment', 'secondary_employment_type', 'secondary_employment_other',
      'secondary_employer_name']) then
      if v_secondary_type is null
        or v_secondary_type <> all (array['mini_job', 'short_term', 'part_time', 'full_time', 'other'])
        or (v_secondary_type = 'full_time' and 'secondary_employment_type' = any (v_changed)) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employment_type:invalid';
      end if;
      if v_secondary_type = 'other' and (
        (v_new ->> 'secondary_employment_other') is null
        or char_length(v_new ->> 'secondary_employment_other') > 100) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employment_other:invalid';
      end if;
      if (v_new ->> 'secondary_employer_name') is null
        or char_length(v_new ->> 'secondary_employer_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employer_name:invalid';
      end if;
    end if;

    -- Vorbeschäftigung (18 Monate).
    if v_had_agency is null and 'had_temp_agency_employment_18m' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'had_temp_agency_employment_18m:invalid';
    end if;
    if v_had_agency is true and (v_changed && array[
      'had_temp_agency_employment_18m', 'prior_agency_employer_name', 'prior_agency_client_name',
      'prior_agency_from', 'prior_agency_to']) then
      if (v_new ->> 'prior_agency_employer_name') is null
        or char_length(v_new ->> 'prior_agency_employer_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_employer_name:invalid';
      end if;
      if (v_new ->> 'prior_agency_client_name') is null
        or char_length(v_new ->> 'prior_agency_client_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_client_name:invalid';
      end if;
      if v_prior_from is null or v_prior_to is null or v_prior_from > v_prior_to then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_period:invalid';
      end if;
      -- The window concerns the END of the period: changing only the start
      -- date must not be blocked by an unchanged, historically valid end date.
      if (v_changed && array['prior_agency_to', 'had_temp_agency_employment_18m'])
        and (v_prior_to > v_today or v_prior_to < v_window_start) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_period:window';
      end if;
    end if;

    -- Kurzfristige Beschäftigung. The stored calendar year is kept; only an
    -- unanswered (NULL) question receives the current Berlin year when it is
    -- answered now. The year is never a staff-editable value.
    if v_had_short is null and 'had_short_term_employment_this_year' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'had_short_term_employment_this_year:invalid';
    end if;
    if v_had_short is true and (v_changed && array['had_short_term_employment_this_year', 'short_term_employment_days'])
      and (v_short_days is null or v_short_days not between 1 and 366) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'short_term_employment_days:invalid';
    end if;
    v_short_year := case
      when v_had_short is null then (v_old ->> 'short_term_employment_year')::integer
      else coalesce((v_old ->> 'short_term_employment_year')::integer, v_year)
    end;

    update public.applicant_profiles
    set
      current_status = v_status::public.current_status_enum,
      other_current_status = v_new ->> 'other_current_status',
      desired_start_date = v_desired,
      has_secondary_employment = v_has_secondary,
      -- A staff member who explicitly sets Ja/Nein on the (revised) question confirms it; an unchanged value does not.
      secondary_employment_confirmed_at = case when 'has_secondary_employment' = any (v_changed) then now() else secondary_employment_confirmed_at end,
      secondary_employment_type = (v_new ->> 'secondary_employment_type')::public.secondary_employment_type_enum,
      secondary_employment_other = v_new ->> 'secondary_employment_other',
      secondary_employer_name = v_new ->> 'secondary_employer_name',
      apprenticeship_company_name = v_new ->> 'apprenticeship_company_name',
      current_employer_name = v_new ->> 'current_employer_name',
      current_employment_type = (v_new ->> 'current_employment_type')::public.current_employment_type_enum,
      had_temp_agency_employment_18m = v_had_agency,
      prior_agency_employer_name = v_new ->> 'prior_agency_employer_name',
      prior_agency_from = (v_new ->> 'prior_agency_from')::date,
      prior_agency_to = (v_new ->> 'prior_agency_to')::date,
      prior_agency_client_name = v_new ->> 'prior_agency_client_name',
      had_short_term_employment_this_year = v_had_short,
      short_term_employment_days = (v_new ->> 'short_term_employment_days')::integer,
      short_term_employment_year = v_short_year
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'bank' then
    -- BANK-01: saving the bank section always re-judges both values, changed
    -- or not, so a legacy blank holder or invalid IBAN cannot be carried
    -- forward silently. Other sections never reach this branch and are not
    -- affected by legacy-invalid bank data. v_new is already normalized
    -- (holder btrimmed, IBAN without spaces and uppercased). btrim strips
    -- spaces only, so a holder made of tabs or newlines survives it as a
    -- non-NULL value: the same '\S' test as update_bank_details and
    -- submit_applicant_onboarding rejects it here too.
    if (v_new ->> 'account_holder') is null
      or (v_new ->> 'account_holder') !~ '\S'
      or char_length(v_new ->> 'account_holder') > 100 then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'account_holder:invalid';
    end if;
    if (v_new ->> 'iban') is null or not public.internal_is_valid_iban(v_new ->> 'iban') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'iban:invalid';
    end if;

    update public.applicant_profiles
    set
      account_holder = v_new ->> 'account_holder',
      iban = v_new ->> 'iban'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

    -- BANK-02: the bank identification the application derived from the NEW IBAN
    -- is stored in this same transaction, after the IBAN itself (the binding
    -- trigger has just cleared the identification of the old IBAN). It is only
    -- written for an IBAN change that really happens here, so an unauthorized
    -- call, a blocked or conflicting correction, or an invalid value never gets
    -- this far. An identification that cannot be stored (it violates the table's
    -- checks) must never block the correction: that sub-block is rolled back on
    -- its own and the IBAN is saved without identification. The binding trigger
    -- additionally drops one that does not describe the stored IBAN.
    if p_bank_lookup_status is not null and 'iban' = any (v_changed) then
      begin
        update public.applicant_profiles
        set
          bank_code = p_bank_code,
          bank_name = p_bank_name,
          bic = p_bic,
          bank_lookup_status = p_bank_lookup_status,
          bank_lookup_source = 'bundesbank_blz',
          bank_directory_version = p_bank_directory_version,
          bank_identified_at = now()
        where applicant_id = p_applicant_id;
      exception when check_violation then
        null;
      end;
    end if;

  elsif p_section = 'tax' then
    if 'tax_id' = any (v_changed) and (v_new ->> 'tax_id') is not null
      and not public.internal_is_valid_tax_id(v_new ->> 'tax_id') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'tax_id:invalid';
    end if;

    -- An unanswered historical NULL stays NULL; a staff member can set Ja or Nein,
    -- never blank an answer out again.
    if 'tax_id_provided_to_other_employer' = any (v_changed) and (v_new ->> 'tax_id_provided_to_other_employer') is null then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'tax_id_provided_to_other_employer:invalid';
    end if;

    update public.applicant_profiles
    set
      tax_id = v_new ->> 'tax_id',
      tax_id_provided_to_other_employer = (v_new ->> 'tax_id_provided_to_other_employer')::boolean
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'insurance' then
    if 'social_security_number' = any (v_changed) and (v_new ->> 'social_security_number') is not null
      and not public.internal_is_valid_social_security_number(v_new ->> 'social_security_number') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'social_security_number:invalid';
    end if;
    if 'insurance_type' = any (v_changed) and coalesce(
      (v_new ->> 'insurance_type') <> all (array['gesetzlich', 'privat']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'insurance_type:invalid';
    end if;
    if 'insurance_status' = any (v_changed) and coalesce(
      (v_new ->> 'insurance_status') <> all (array['self', 'family']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'insurance_status:invalid';
    end if;
    if 'provider_name' = any (v_changed) and (
      (v_new ->> 'provider_name') is null or char_length(v_new ->> 'provider_name') > 150) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'provider_name:invalid';
    end if;

    update public.applicant_profiles
    set
      social_security_number = v_new ->> 'social_security_number',
      insurance_type = (v_new ->> 'insurance_type')::public.insurance_type_enum,
      insurance_status = (v_new ->> 'insurance_status')::public.insurance_status_enum,
      provider_name = v_new ->> 'provider_name'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  else
    -- residence: applicable only to an applicant stored as non-EU.
    if v_is_eu is distinct from false then
      raise exception 'section not applicable' using errcode = 'P0004', hint = 'section_not_applicable';
    end if;

    update public.applicant_profiles
    set
      residence_permit_valid_until = (v_new ->> 'residence_permit_valid_until')::date,
      work_permit_valid_until = (v_new ->> 'work_permit_valid_until')::date
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;
  end if;

  if cardinality(v_changed) = 0 then
    outcome := 'no_change';
    version := v_version;
    changed_fields := '{}';
    return next;
    return;
  end if;

  insert into public.applicant_change_events (applicant_id, actor_user_id, actor_role, actor_name)
  values (
    p_applicant_id, p_actor_user_id,
    -- The recorded role is derived here from the account, never taken from the caller.
    case when p_actor_role = 'office' and public.internal_office_actor_is_admin(p_actor_user_id)
      then 'admin' else p_actor_role end,
    v_actor_name
  )
  returning id into v_event_id;

  insert into public.applicant_change_event_fields (
    event_id, ordinal, field_key, previous_value, new_value, redaction
  )
  select
    v_event_id,
    (row_number() over (order by t.ord))::smallint,
    t.k,
    case
      when t.k = 'social_security_number' then null
      when t.k in ('iban', 'tax_id') then to_jsonb(public.internal_mask_last4(v_old ->> t.k))
      else nullif(v_old -> t.k, 'null'::jsonb)
    end,
    case
      when t.k = 'social_security_number' then null
      when t.k in ('iban', 'tax_id') then to_jsonb(public.internal_mask_last4(v_new ->> t.k))
      else nullif(v_new -> t.k, 'null'::jsonb)
    end,
    case
      when t.k = 'social_security_number' then 'changed_only'
      when t.k in ('iban', 'tax_id') then 'masked_last4'
      else 'none'
    end
  from unnest(v_keys) with ordinality as t(k, ord)
  where t.k = any (v_changed);

  select p.updated_at into v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  outcome := 'saved';
  event_id := v_event_id;
  changed_fields := v_changed;
  version := v_version;
  return next;
end;
$function$;

revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamp with time zone, text, text, text, text, text, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamp with time zone, text, text, text, text, text, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.trg_office_activity_staff_corrections()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if new.actor_role in ('office', 'admin') then
    perform public.internal_record_office_activity(new.applicant_id, 'office_data_correction', new.actor_user_id, 'applicant_change_events', new.id);
  end if;
  return null;
end;
$function$;

revoke all on function public.trg_office_activity_staff_corrections() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.zvoove_export_acquire_claim(p_applicant_id uuid, p_office_branch branch_enum, p_office_user_id uuid, p_scope text DEFAULT 'full'::text)
 RETURNS TABLE(export_claim_token uuid, export_attempt_id uuid, applicant_id uuid, personalnummer text, resource_type text, zvoove_resource_id text, zvoove_office_id integer, branch branch_enum, personalnummer_source text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_workflow_status public.office_workflow_status_enum;
  v_current public.zvoove_links;
  v_link public.zvoove_links;
  v_had_previous_claim boolean;
  v_previous_claim_token uuid;
  v_attempt_id uuid;
  v_abandoned_attempt_id uuid;
begin
  if p_applicant_id is null or p_office_branch is null then
    raise exception 'p_applicant_id and p_office_branch are required' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if p_scope is null or p_scope not in ('full', 'documents_only') then
    raise exception 'p_scope must be full or documents_only' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  select w.status into v_workflow_status
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant is not exportable' using errcode = 'P0003';
  end if;

  if p_scope = 'full' and v_workflow_status <> 'export_ready' then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  if p_scope = 'documents_only' and v_workflow_status <> 'exported' then
    raise exception 'applicant has not been exported'
      using errcode = 'P0003';
  end if;

  select l.* into v_current
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'zvoove link not found for applicant %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if not (
    v_current.export_claim_token is null
    or v_current.export_claimed_at < now() - public.zvoove_export_claim_staleness_threshold()
  ) then
    -- A live, non-stale claim is already held by someone else — a
    -- routine, expected concurrency outcome, not a failure. Zero rows
    -- returned, no exception, no attempt row created, nothing finalized.
    -- Applies equally across scopes: a full export and a documents-only
    -- export share this one claim.
    return;
  end if;

  v_had_previous_claim := v_current.export_claim_token is not null;
  v_previous_claim_token := v_current.export_claim_token;

  update public.zvoove_links l
  set export_claim_token = gen_random_uuid(), export_claimed_at = now()
  where l.applicant_id = p_applicant_id
  returning l.* into v_link;

  if v_had_previous_claim then
    update public.applicant_zvoove_export_attempts att
    set status = 'failed', error_code = 'claim_abandoned', resolved_at = now()
    where att.applicant_id = p_applicant_id
      and att.claim_token = v_previous_claim_token
      and att.status = 'pending'
    returning att.id into v_abandoned_attempt_id;

    if not found then
      raise exception 'stale export claim % for applicant % had no matching pending export attempt to abandon',
        v_previous_claim_token, p_applicant_id
        using errcode = 'P0005';
    end if;
  end if;

  insert into public.applicant_zvoove_export_attempts (
    applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id,
    initiated_by, claim_token, status, scope
  ) values (
    v_link.applicant_id, v_link.personalnummer, v_link.resource_type, v_link.zvoove_resource_id,
    p_office_user_id, v_link.export_claim_token, 'pending', p_scope
  )
  returning id into v_attempt_id;

  return query
  select v_link.export_claim_token, v_attempt_id, v_link.applicant_id, v_link.personalnummer,
    v_link.resource_type, v_link.zvoove_resource_id, v_link.zvoove_office_id, v_link.branch,
    v_link.personalnummer_source;
end;
$function$;

revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text) to service_role;

CREATE OR REPLACE FUNCTION public.zvoove_resolve_document_export_by_evidence(p_claim_token uuid, p_applicant_id uuid, p_applicant_document_id uuid, p_sha256_checksum text, p_resolved_resource_type text, p_resolved_resource_id text, p_document_route text, p_resolved_by uuid, p_outcome text, p_note text, p_zvoove_kontakt_id integer DEFAULT NULL::integer, p_zvoove_contact_id integer DEFAULT NULL::integer, p_zvoove_contact_db_id integer DEFAULT NULL::integer)
 RETURNS TABLE(resolution text, document_export_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_note text;
  v_attempt_id uuid;
  v_row public.applicant_zvoove_document_exports%rowtype;
  v_new_id uuid;
begin
  if p_claim_token is null or p_applicant_id is null or p_applicant_document_id is null
     or p_resolved_by is null or p_outcome is null or p_note is null
     or p_resolved_resource_type is null or p_resolved_resource_id is null or p_document_route is null then
    raise exception 'all identifying parameters and a note are required' using errcode = 'P0004';
  end if;

  if p_outcome not in ('attested_absent', 'adopted_existing') then
    raise exception 'invalid resolution outcome: %', p_outcome using errcode = 'P0004';
  end if;

  if p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  if p_sha256_checksum is null or p_sha256_checksum !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256_checksum must be a 64-character lowercase hex digest' using errcode = 'P0004';
  end if;

  v_note := btrim(p_note);
  if v_note = '' then
    raise exception 'resolution note must not be blank' using errcode = 'P0004';
  end if;
  if char_length(v_note) > 1000 then
    raise exception 'resolution note is too long' using errcode = 'P0004';
  end if;

  if p_outcome = 'adopted_existing' and (p_zvoove_contact_id is null or p_zvoove_contact_db_id is null) then
    raise exception 'adopting an existing file needs its identifiers' using errcode = 'P0004';
  end if;
  if p_outcome = 'attested_absent'
     and (p_zvoove_contact_id is not null or p_zvoove_contact_db_id is not null or p_zvoove_kontakt_id is not null) then
    raise exception 'an absence attestation must not carry file identifiers' using errcode = 'P0004';
  end if;
  if p_resolved_resource_type = 'employee' and p_zvoove_kontakt_id is not null then
    raise exception 'employees have no Kontakt' using errcode = 'P0004';
  end if;

  -- 2) the caller's own documents_only claim
  select att.id into v_attempt_id
  from public.applicant_zvoove_export_attempts att
  join public.zvoove_links l on l.applicant_id = att.applicant_id
  where att.applicant_id = p_applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
    and att.scope = 'documents_only'
    and att.initiated_by = p_resolved_by
    and l.export_claim_token = p_claim_token
  for update of att;

  if not found then
    raise exception 'export claim not found, already finalized, or not held by this user'
      using errcode = 'P0002';
  end if;

  -- 3) Office user in the applicant's branch
  if not exists (
    select 1 from public.applicant_profiles p
    where p.applicant_id = p_applicant_id
      and public.internal_office_actor_in_branch(p_resolved_by, p.branch)
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  -- 4) the applicant's current target
  if not exists (
    select 1 from public.zvoove_links l
    where l.applicant_id = p_applicant_id
      and l.resource_type = p_resolved_resource_type
      and l.zvoove_resource_id = p_resolved_resource_id
  ) then
    raise exception 'target is not the applicant''s current Zvoove link' using errcode = 'P0003';
  end if;

  -- 5) the exact uncertain row
  select e.* into v_row
  from public.applicant_zvoove_document_exports e
  join public.applicant_documents d on d.id = e.applicant_document_id and d.applicant_id = p_applicant_id
  where e.applicant_document_id = p_applicant_document_id
    and e.sha256_checksum = p_sha256_checksum
    and e.resolved_resource_type = p_resolved_resource_type
    and e.resolved_resource_id = p_resolved_resource_id
    and e.document_route = p_document_route
    and e.status = 'reconciliation_required'
  for update of e;

  if not found then
    raise exception 'document export is not awaiting reconciliation' using errcode = 'P0003';
  end if;

  if p_outcome = 'attested_absent' then
    -- 6)
    if v_row.zvoove_contact_id is not null or v_row.zvoove_contact_db_id is not null then
      raise exception 'document export references a Zvoove file and cannot be released' using errcode = 'P0003';
    end if;
    if v_row.created_at > now() - interval '10 minutes' then
      raise exception 'uncertain export is too recent to be treated as absent' using errcode = 'P0006';
    end if;

    update public.applicant_zvoove_document_exports e
    set status = 'failed',
        reconciliation_resolved_at = now(),
        reconciliation_resolved_by = p_resolved_by,
        reconciliation_note = v_note,
        reconciliation_outcome = 'attested_absent'
    where e.id = v_row.id;

    return query select 'released'::text, v_row.id;
    return;
  end if;

  -- adopted_existing
  if (v_row.zvoove_contact_id is not null and v_row.zvoove_contact_id <> p_zvoove_contact_id)
     or (v_row.zvoove_contact_db_id is not null and v_row.zvoove_contact_db_id <> p_zvoove_contact_db_id) then
    raise exception 'supplied file does not match the file recorded for this export' using errcode = 'P0003';
  end if;

  update public.applicant_zvoove_document_exports e
  set status = 'failed',
      reconciliation_resolved_at = now(),
      reconciliation_resolved_by = p_resolved_by,
      reconciliation_note = v_note,
      reconciliation_outcome = 'adopted_existing'
  where e.id = v_row.id;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, applicant_document_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    'success', v_row.file_size_bytes, now()
  )
  returning id into v_new_id;

  return query select 'adopted'::text, v_new_id;
end;
$function$;

revoke all on function public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer) to service_role;

CREATE OR REPLACE FUNCTION public.zvoove_resolve_receipt_export_by_evidence(p_claim_token uuid, p_applicant_id uuid, p_submission_receipt_id uuid, p_sha256_checksum text, p_resolved_resource_type text, p_resolved_resource_id text, p_document_route text, p_resolved_by uuid, p_outcome text, p_note text, p_zvoove_kontakt_id integer DEFAULT NULL::integer, p_zvoove_contact_id integer DEFAULT NULL::integer, p_zvoove_contact_db_id integer DEFAULT NULL::integer)
 RETURNS TABLE(resolution text, document_export_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_note text;
  v_attempt_id uuid;
  v_row public.applicant_zvoove_document_exports%rowtype;
  v_new_id uuid;
begin
  if p_claim_token is null or p_applicant_id is null or p_submission_receipt_id is null
     or p_resolved_by is null or p_outcome is null or p_note is null
     or p_resolved_resource_type is null or p_resolved_resource_id is null or p_document_route is null then
    raise exception 'all identifying parameters and a note are required' using errcode = 'P0004';
  end if;
  if p_outcome not in ('attested_absent', 'adopted_existing') then
    raise exception 'invalid resolution outcome: %', p_outcome using errcode = 'P0004';
  end if;
  if p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;
  if p_sha256_checksum is null or p_sha256_checksum !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256_checksum must be a 64-character lowercase hex digest' using errcode = 'P0004';
  end if;

  v_note := btrim(p_note);
  if v_note = '' then
    raise exception 'resolution note must not be blank' using errcode = 'P0004';
  end if;
  if char_length(v_note) > 1000 then
    raise exception 'resolution note is too long' using errcode = 'P0004';
  end if;
  if p_outcome = 'adopted_existing' and (p_zvoove_contact_id is null or p_zvoove_contact_db_id is null) then
    raise exception 'adopting an existing file needs its identifiers' using errcode = 'P0004';
  end if;
  if p_outcome = 'attested_absent'
     and (p_zvoove_contact_id is not null or p_zvoove_contact_db_id is not null or p_zvoove_kontakt_id is not null) then
    raise exception 'an absence attestation must not carry file identifiers' using errcode = 'P0004';
  end if;
  if p_resolved_resource_type = 'employee' and p_zvoove_kontakt_id is not null then
    raise exception 'employees have no Kontakt' using errcode = 'P0004';
  end if;

  select att.id into v_attempt_id
  from public.applicant_zvoove_export_attempts att
  join public.zvoove_links l on l.applicant_id = att.applicant_id
  where att.applicant_id = p_applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
    and att.scope = 'documents_only'
    and att.initiated_by = p_resolved_by
    and l.export_claim_token = p_claim_token
  for update of att;

  if not found then
    raise exception 'export claim not found, already finalized, or not held by this user' using errcode = 'P0002';
  end if;

  if not exists (
    select 1 from public.applicant_profiles p
    where p.applicant_id = p_applicant_id
      and public.internal_office_actor_in_branch(p_resolved_by, p.branch)
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  if not exists (
    select 1 from public.zvoove_links l
    where l.applicant_id = p_applicant_id
      and l.resource_type = p_resolved_resource_type
      and l.zvoove_resource_id = p_resolved_resource_id
  ) then
    raise exception 'target is not the applicant''s current Zvoove link' using errcode = 'P0003';
  end if;

  select e.* into v_row
  from public.applicant_zvoove_document_exports e
  join public.submission_receipts r on r.id = e.submission_receipt_id and r.applicant_id = p_applicant_id
  where e.submission_receipt_id = p_submission_receipt_id
    and e.sha256_checksum = p_sha256_checksum
    and e.resolved_resource_type = p_resolved_resource_type
    and e.resolved_resource_id = p_resolved_resource_id
    and e.document_route = p_document_route
    and e.status = 'reconciliation_required'
  for update of e;

  if not found then
    raise exception 'receipt export is not awaiting reconciliation' using errcode = 'P0003';
  end if;

  if p_outcome = 'attested_absent' then
    if v_row.zvoove_contact_id is not null or v_row.zvoove_contact_db_id is not null then
      raise exception 'receipt export references a Zvoove file and cannot be released' using errcode = 'P0003';
    end if;
    if v_row.created_at > now() - interval '10 minutes' then
      raise exception 'uncertain export is too recent to be treated as absent' using errcode = 'P0006';
    end if;

    update public.applicant_zvoove_document_exports e
    set status = 'failed',
        reconciliation_resolved_at = now(),
        reconciliation_resolved_by = p_resolved_by,
        reconciliation_note = v_note,
        reconciliation_outcome = 'attested_absent'
    where e.id = v_row.id;

    return query select 'released'::text, v_row.id;
    return;
  end if;

  if (v_row.zvoove_contact_id is not null and v_row.zvoove_contact_id <> p_zvoove_contact_id)
     or (v_row.zvoove_contact_db_id is not null and v_row.zvoove_contact_db_id <> p_zvoove_contact_db_id) then
    raise exception 'supplied file does not match the file recorded for this export' using errcode = 'P0003';
  end if;

  update public.applicant_zvoove_document_exports e
  set status = 'failed',
      reconciliation_resolved_at = now(),
      reconciliation_resolved_by = p_resolved_by,
      reconciliation_note = v_note,
      reconciliation_outcome = 'adopted_existing'
  where e.id = v_row.id;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, submission_receipt_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_submission_receipt_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    'success', v_row.file_size_bytes, now()
  )
  returning id into v_new_id;

  return query select 'adopted'::text, v_new_id;
end;
$function$;

revoke all on function public.zvoove_resolve_receipt_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.zvoove_resolve_receipt_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer) to service_role;

-- ---------------------------------------------------------------------
-- 5) The two resolution tables stay writable only through the functions above.
-- ---------------------------------------------------------------------
revoke insert, update, delete, truncate on table public.applicant_document_requirement_completions
  from public, anon, authenticated, service_role;
revoke insert, update, delete, truncate on table public.applicant_document_requirement_waivers
  from public, anon, authenticated, service_role;
