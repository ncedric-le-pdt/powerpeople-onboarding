-- Informationen anfordern: Office asks an applicant a question, the applicant
-- answers through a tokenized link (no login), Office reviews the answer and
-- resolves the request by hand.
--
-- Until now "Informationen anfordern" was only the workflow transition
-- new|supplied -> missing_info_requested with an internal clarification note;
-- the applicant never heard about it. This migration adds the communication
-- itself and leaves the workflow machine untouched:
--
--   applicant_information_requests            one row per request (history is
--       never deleted; an applicant can have many). Holds the Office message,
--       the SHA-256 hash of the response token (the raw token only exists in
--       the email), expiry, the delivery summary, the answer and its
--       timestamp, and the manual resolution.
--   applicant_information_request_deliveries  one row per email attempt
--       (claimed -> sent | failed | unknown). Only a finalize call after a
--       confirmed provider acceptance records 'sent'.
--
-- Status of a request (derived, never stored):
--   awaiting  no answer yet
--   answered  answered, not yet reviewed by Office
--   resolved  Office marked it resolved after reading the answer
-- An answer never resolves a request and never changes the workflow status.
-- Resolving requires an answer (Office has to see it first).
--
-- Access: RLS on, no policy, no grant to any API role. Every read and write
-- goes through the SECURITY DEFINER functions below, all executable by
-- service_role only. The token hash is never returned by any function.
--
-- Workflow compatibility: creating a request from workflow status 'new' or
-- 'supplied' also performs the existing transition to
-- 'missing_info_requested' (reusing office_transition_applicant_workflow, with
-- the request message as clarification reason) in the same transaction.
-- In every other status (missing_info_requested, export_ready, exported) the
-- workflow status is left as it is.
--
-- Aktualisierungen: office_get_document_update_queue is extended (new column
-- information_responses) so that an answered, unresolved request shows up in
-- the existing queue. Document Nachreichung rows are computed exactly as
-- before. "Processed" for an answer means: the request is resolved.

create table public.applicant_information_requests (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  message text not null
    check (message !~ '^\s|\s$' and char_length(message) between 1 and 2000),
  recipient_email text not null
    check (recipient_email = lower(btrim(recipient_email)) and recipient_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
           and char_length(recipient_email) <= 254),
  -- Client request key: the same logical submit (double click, retry) can
  -- create at most one request.
  request_key text not null
    check (char_length(btrim(request_key)) between 1 and 200),
  requested_by uuid
    references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  token_hash text not null
    check (token_hash ~ '^[0-9a-f]{64}$'),
  token_expires_at timestamptz not null,
  delivery_status text not null default 'pending'
    check (delivery_status in ('pending', 'sent', 'failed', 'unknown')),
  delivery_attempts integer not null default 0
    check (delivery_attempts >= 0),
  last_delivery_attempt_at timestamptz,
  sent_at timestamptz,
  last_error_code text,
  answer text
    check (answer is null or (answer !~ '^\s|\s$' and char_length(answer) between 1 and 5000)),
  answered_at timestamptz,
  resolved_at timestamptz,
  resolved_by uuid
    references auth.users (id) on delete set null,
  constraint applicant_information_requests_answer_pair
    check ((answer is null) = (answered_at is null)),
  constraint applicant_information_requests_resolved_needs_answer
    check (resolved_at is null or answered_at is not null),
  constraint applicant_information_requests_unique_key unique (applicant_id, request_key),
  constraint applicant_information_requests_unique_token unique (token_hash)
);

create index idx_applicant_information_requests_applicant
  on public.applicant_information_requests (applicant_id, created_at desc);

-- Answered and not yet reviewed: the Aktualisierungen source.
create index idx_applicant_information_requests_open_answers
  on public.applicant_information_requests (applicant_id)
  where answered_at is not null and resolved_at is null;

create table public.applicant_information_request_deliveries (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null
    references public.applicant_information_requests (id) on delete cascade,
  status text not null default 'claimed'
    check (status in ('claimed', 'sent', 'failed', 'unknown')),
  initiated_by uuid
    references auth.users (id) on delete set null,
  provider_message_id text,
  error_code text,
  created_at timestamptz not null default now(),
  finalized_at timestamptz,
  constraint applicant_information_request_deliveries_finalized check (
    (status = 'claimed' and finalized_at is null)
    or (status <> 'claimed' and finalized_at is not null)
  )
);

-- One send in flight per request, enforced by the database.
create unique index applicant_information_request_deliveries_one_claimed
  on public.applicant_information_request_deliveries (request_id)
  where status = 'claimed';

create index idx_applicant_information_request_deliveries_request
  on public.applicant_information_request_deliveries (request_id, created_at desc);

do $$
declare
  t text;
begin
  foreach t in array array['applicant_information_requests', 'applicant_information_request_deliveries'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public', t);
    execute format('revoke all on table public.%I from anon', t);
    execute format('revoke all on table public.%I from authenticated', t);
    execute format('revoke all on table public.%I from service_role', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- Internal helper (executable by no role)
-- ---------------------------------------------------------------------
-- P0004 missing input, P0002 unknown office user / wrong branch / unknown or
-- other-branch applicant (all the same error, nothing leaks across branches).
create function public.internal_information_request_assert_scope(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) or not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.internal_information_request_assert_scope(uuid, uuid, public.branch_enum) from public;
revoke all on function public.internal_information_request_assert_scope(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.internal_information_request_assert_scope(uuid, uuid, public.branch_enum) from authenticated;
revoke all on function public.internal_information_request_assert_scope(uuid, uuid, public.branch_enum) from service_role;

-- A claimed delivery that was never finalized (the process died between the
-- provider call and the record) is closed as 'unknown' after this long. The
-- email may or may not exist, so it is never shown as sent.
create function public.internal_information_request_expire_stale_deliveries(p_request_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_information_request_deliveries d
  set status = 'unknown', error_code = 'STALE_CLAIM', finalized_at = now()
  where d.request_id = p_request_id
    and d.status = 'claimed'
    and d.created_at < now() - interval '10 minutes';

  update public.applicant_information_requests r
  set delivery_status = 'unknown', last_error_code = 'STALE_CLAIM'
  where r.id = p_request_id
    and r.delivery_status = 'pending'
    and not exists (
      select 1 from public.applicant_information_request_deliveries d
      where d.request_id = r.id and d.status = 'claimed'
    );
end;
$$;

revoke all on function public.internal_information_request_expire_stale_deliveries(uuid) from public;
revoke all on function public.internal_information_request_expire_stale_deliveries(uuid) from anon;
revoke all on function public.internal_information_request_expire_stale_deliveries(uuid) from authenticated;
revoke all on function public.internal_information_request_expire_stale_deliveries(uuid) from service_role;

-- ---------------------------------------------------------------------
-- Office: create a request (claims the first delivery)
-- ---------------------------------------------------------------------
-- outcome: created | duplicate_request | missing_email | invalid_email.
-- Errors: P0002 not found (also another branch), P0003 applicant not
-- submitted, P0004 invalid input.
create function public.office_create_information_request(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_message text,
  p_request_key text,
  p_token_hash text,
  p_expires_at timestamptz
)
returns table (
  outcome text,
  request_id uuid,
  delivery_id uuid,
  recipient_email text,
  expires_at timestamptz,
  workflow_transitioned boolean
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_message text;
  v_email text;
  v_status public.applicant_status_enum;
  v_workflow public.office_workflow_status_enum;
  v_existing uuid;
  v_request uuid;
  v_delivery uuid;
begin
  -- btrim() only strips spaces; strip every kind of whitespace (newlines, tabs) at both ends.
  v_message := regexp_replace(p_message, '^\s+|\s+$', '', 'g');
  if v_message is null or char_length(v_message) not between 1 and 2000
     or p_request_key is null or char_length(btrim(p_request_key)) not between 1 and 200
     or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_expires_at is null or p_expires_at <= now() or p_expires_at > now() + interval '90 days' then
    raise exception 'invalid information request input' using errcode = 'P0004';
  end if;

  perform public.internal_information_request_assert_scope(p_applicant_id, p_office_user_id, p_office_branch);

  select a.status, lower(btrim(a.email)) into v_status, v_email
  from public.applicants a
  where a.id = p_applicant_id;

  if v_status <> 'submitted' then
    raise exception 'applicant has not submitted the onboarding' using errcode = 'P0003';
  end if;

  select r.id into v_existing
  from public.applicant_information_requests r
  where r.applicant_id = p_applicant_id and r.request_key = p_request_key;

  if v_existing is not null then
    outcome := 'duplicate_request';
    request_id := v_existing;
    return next;
    return;
  end if;

  if v_email is null or v_email = '' then
    outcome := 'missing_email';
    return next;
    return;
  end if;
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or char_length(v_email) > 254 then
    outcome := 'invalid_email';
    return next;
    return;
  end if;

  begin
    insert into public.applicant_information_requests (
      applicant_id, message, recipient_email, request_key, requested_by, token_hash, token_expires_at,
      delivery_status, delivery_attempts, last_delivery_attempt_at
    )
    values (
      p_applicant_id, v_message, v_email, p_request_key, p_office_user_id, p_token_hash, p_expires_at,
      'pending', 1, now()
    )
    returning id into v_request;
  exception
    when unique_violation then
      -- A concurrent submit of the same logical request won the insert.
      select r.id into v_existing
      from public.applicant_information_requests r
      where r.applicant_id = p_applicant_id and r.request_key = p_request_key;
      if v_existing is null then
        raise;
      end if;
      outcome := 'duplicate_request';
      request_id := v_existing;
      return next;
      return;
  end;

  insert into public.applicant_information_request_deliveries (request_id, initiated_by)
  values (v_request, p_office_user_id)
  returning id into v_delivery;

  -- Keep the Prüfstatus in step with the existing action: new and supplied
  -- move to missing_info_requested (message as reason). Any other status is
  -- left alone.
  select w.status into v_workflow
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;

  if v_workflow in ('new', 'supplied') then
    perform public.office_transition_applicant_workflow(
      p_applicant_id, 'missing_info_requested', p_office_user_id, v_message, p_office_branch
    );
    workflow_transitioned := true;
  else
    workflow_transitioned := false;
  end if;

  outcome := 'created';
  request_id := v_request;
  delivery_id := v_delivery;
  recipient_email := v_email;
  expires_at := p_expires_at;
  return next;
end;
$$;

revoke all on function public.office_create_information_request(uuid, uuid, public.branch_enum, text, text, text, timestamptz) from public;
revoke all on function public.office_create_information_request(uuid, uuid, public.branch_enum, text, text, text, timestamptz) from anon;
revoke all on function public.office_create_information_request(uuid, uuid, public.branch_enum, text, text, text, timestamptz) from authenticated;
grant execute on function public.office_create_information_request(uuid, uuid, public.branch_enum, text, text, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- Office: send again (only after a failed or unconfirmed delivery)
-- ---------------------------------------------------------------------
-- A new token replaces the old hash (the raw token of an earlier attempt is
-- gone), so a link from an unconfirmed earlier email stops working once the
-- new one is issued. outcome: claimed | in_flight | not_retryable.
create function public.office_claim_information_request_redelivery(
  p_request_id uuid,
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_token_hash text,
  p_expires_at timestamptz
)
returns table (
  outcome text,
  delivery_id uuid,
  recipient_email text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
  v_delivery uuid;
begin
  if p_request_id is null
     or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_expires_at is null or p_expires_at <= now() or p_expires_at > now() + interval '90 days' then
    raise exception 'invalid information request input' using errcode = 'P0004';
  end if;

  perform public.internal_information_request_assert_scope(p_applicant_id, p_office_user_id, p_office_branch);

  select * into v_req
  from public.applicant_information_requests r
  where r.id = p_request_id and r.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'information request not found' using errcode = 'P0002';
  end if;

  perform public.internal_information_request_expire_stale_deliveries(p_request_id);

  select * into v_req from public.applicant_information_requests r where r.id = p_request_id;

  if v_req.delivery_status = 'pending' then
    outcome := 'in_flight';
    return next;
    return;
  end if;

  if v_req.answered_at is not null or v_req.resolved_at is not null or v_req.delivery_status = 'sent' then
    outcome := 'not_retryable';
    return next;
    return;
  end if;

  update public.applicant_information_requests r
  set token_hash = p_token_hash,
      token_expires_at = p_expires_at,
      delivery_status = 'pending',
      delivery_attempts = r.delivery_attempts + 1,
      last_delivery_attempt_at = now(),
      last_error_code = null
  where r.id = p_request_id;

  insert into public.applicant_information_request_deliveries (request_id, initiated_by)
  values (p_request_id, p_office_user_id)
  returning id into v_delivery;

  outcome := 'claimed';
  delivery_id := v_delivery;
  recipient_email := v_req.recipient_email;
  expires_at := p_expires_at;
  return next;
end;
$$;

revoke all on function public.office_claim_information_request_redelivery(uuid, uuid, uuid, public.branch_enum, text, timestamptz) from public;
revoke all on function public.office_claim_information_request_redelivery(uuid, uuid, uuid, public.branch_enum, text, timestamptz) from anon;
revoke all on function public.office_claim_information_request_redelivery(uuid, uuid, uuid, public.branch_enum, text, timestamptz) from authenticated;
grant execute on function public.office_claim_information_request_redelivery(uuid, uuid, uuid, public.branch_enum, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- Record the outcome of a delivery attempt
-- ---------------------------------------------------------------------
-- p_outcome: sent (provider accepted) | failed (confirmed not sent) |
-- unknown (the email may exist). Returns 'recorded' or 'not_claimed' (the
-- delivery was already finalized, e.g. closed as stale).
create function public.office_finalize_information_request_delivery(
  p_delivery_id uuid,
  p_office_user_id uuid,
  p_outcome text,
  p_provider_message_id text,
  p_error_code text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request uuid;
begin
  if p_delivery_id is null or p_office_user_id is null or p_outcome is null
     or p_outcome not in ('sent', 'failed', 'unknown') then
    raise exception 'invalid delivery outcome' using errcode = 'P0004';
  end if;

  select d.request_id into v_request
  from public.applicant_information_request_deliveries d
  where d.id = p_delivery_id and d.initiated_by = p_office_user_id;

  if v_request is null then
    raise exception 'delivery not found' using errcode = 'P0002';
  end if;

  perform 1 from public.applicant_information_requests r where r.id = v_request for update;

  update public.applicant_information_request_deliveries d
  set status = p_outcome,
      provider_message_id = case when p_outcome = 'sent' then left(p_provider_message_id, 200) end,
      error_code = case when p_outcome = 'sent' then null else left(p_error_code, 100) end,
      finalized_at = now()
  where d.id = p_delivery_id and d.status = 'claimed';

  if not found then
    return 'not_claimed';
  end if;

  update public.applicant_information_requests r
  set delivery_status = p_outcome,
      sent_at = case when p_outcome = 'sent' then now() else r.sent_at end,
      last_error_code = case when p_outcome = 'sent' then null else left(p_error_code, 100) end,
      -- A confirmed non-delivery means nobody holds the link: close it.
      token_expires_at = case when p_outcome = 'failed' then least(r.token_expires_at, now()) else r.token_expires_at end
  where r.id = v_request;

  return 'recorded';
end;
$$;

revoke all on function public.office_finalize_information_request_delivery(uuid, uuid, text, text, text) from public;
revoke all on function public.office_finalize_information_request_delivery(uuid, uuid, text, text, text) from anon;
revoke all on function public.office_finalize_information_request_delivery(uuid, uuid, text, text, text) from authenticated;
grant execute on function public.office_finalize_information_request_delivery(uuid, uuid, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- Office: history of one applicant
-- ---------------------------------------------------------------------
create function public.office_get_applicant_information_requests(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  request_id uuid,
  message text,
  recipient_email text,
  requested_by_name text,
  created_at timestamptz,
  token_expires_at timestamptz,
  delivery_status text,
  delivery_attempts integer,
  last_delivery_attempt_at timestamptz,
  sent_at timestamptz,
  last_error_code text,
  answer text,
  answered_at timestamptz,
  resolved_at timestamptz,
  resolved_by_name text,
  status text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  return query
  select
    r.id,
    r.message,
    r.recipient_email,
    ru.full_name,
    r.created_at,
    r.token_expires_at,
    -- A claim older than the staleness window is shown as unconfirmed, never as pending forever.
    case when r.delivery_status = 'pending'
              and r.last_delivery_attempt_at < now() - interval '10 minutes'
         then 'unknown' else r.delivery_status end,
    r.delivery_attempts,
    r.last_delivery_attempt_at,
    r.sent_at,
    r.last_error_code,
    r.answer,
    r.answered_at,
    r.resolved_at,
    qu.full_name,
    case
      when r.resolved_at is not null then 'resolved'
      when r.answered_at is not null then 'answered'
      else 'awaiting'
    end
  from public.applicant_information_requests r
  left join public.office_users ru on ru.id = r.requested_by
  left join public.office_users qu on qu.id = r.resolved_by
  where r.applicant_id = p_applicant_id
  order by r.created_at desc, r.id desc;
end;
$$;

revoke all on function public.office_get_applicant_information_requests(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_information_requests(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_information_requests(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_information_requests(uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- Office: resolve after reviewing the answer
-- ---------------------------------------------------------------------
-- outcome: resolved | already_resolved. P0003: no answer yet.
create function public.office_resolve_information_request(
  p_request_id uuid,
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_req public.applicant_information_requests%rowtype;
begin
  if p_request_id is null then
    raise exception 'request is required' using errcode = 'P0004';
  end if;

  perform public.internal_information_request_assert_scope(p_applicant_id, p_office_user_id, p_office_branch);

  select * into v_req
  from public.applicant_information_requests r
  where r.id = p_request_id and r.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'information request not found' using errcode = 'P0002';
  end if;

  if v_req.resolved_at is not null then
    outcome := 'already_resolved';
    return next;
    return;
  end if;

  if v_req.answered_at is null then
    raise exception 'information request has no answer yet' using errcode = 'P0003';
  end if;

  update public.applicant_information_requests r
  set resolved_at = now(), resolved_by = p_office_user_id
  where r.id = p_request_id;

  outcome := 'resolved';
  return next;
end;
$$;

revoke all on function public.office_resolve_information_request(uuid, uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_resolve_information_request(uuid, uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_resolve_information_request(uuid, uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_resolve_information_request(uuid, uuid, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- Applicant (token holder): read and answer
-- ---------------------------------------------------------------------
-- Both take the SHA-256 hash of the link token. An unknown token reveals
-- nothing; an expired one reveals nothing but that it expired. Only the
-- Office message is ever returned, never the applicant's own data or an
-- earlier answer.
-- outcome: ok | invalid | expired | answered
create function public.information_request_lookup(p_token_hash text)
returns table (
  outcome text,
  message text,
  answered_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select * into v_req from public.applicant_information_requests r where r.token_hash = p_token_hash;

  if not found then
    outcome := 'invalid';
  elsif v_req.answered_at is not null then
    outcome := 'answered';
    answered_at := v_req.answered_at;
  elsif v_req.token_expires_at <= now() then
    outcome := 'expired';
  else
    outcome := 'ok';
    message := v_req.message;
    expires_at := v_req.token_expires_at;
  end if;
  return next;
end;
$$;

revoke all on function public.information_request_lookup(text) from public;
revoke all on function public.information_request_lookup(text) from anon;
revoke all on function public.information_request_lookup(text) from authenticated;
grant execute on function public.information_request_lookup(text) to service_role;

-- outcome: submitted | already_answered | expired | invalid | invalid_answer
-- The answer is write-once: the row is locked, and a second submit (double
-- click, retry, second tab) finds the first answer and changes nothing.
create function public.information_request_submit_answer(p_token_hash text, p_answer text)
returns table (
  outcome text,
  answered_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
  v_answer text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select * into v_req
  from public.applicant_information_requests r
  where r.token_hash = p_token_hash
  for update;

  if not found then
    outcome := 'invalid';
    return next;
    return;
  end if;

  if v_req.answered_at is not null then
    outcome := 'already_answered';
    answered_at := v_req.answered_at;
    return next;
    return;
  end if;

  if v_req.token_expires_at <= now() then
    outcome := 'expired';
    return next;
    return;
  end if;

  v_answer := regexp_replace(p_answer, '^\s+|\s+$', '', 'g');
  if v_answer is null or char_length(v_answer) not between 1 and 5000 then
    outcome := 'invalid_answer';
    return next;
    return;
  end if;

  update public.applicant_information_requests r
  set answer = v_answer, answered_at = now()
  where r.id = v_req.id
  returning r.answered_at into answered_at;

  outcome := 'submitted';
  return next;
end;
$$;

revoke all on function public.information_request_submit_answer(text, text) from public;
revoke all on function public.information_request_submit_answer(text, text) from anon;
revoke all on function public.information_request_submit_answer(text, text) from authenticated;
grant execute on function public.information_request_submit_answer(text, text) to service_role;

-- ---------------------------------------------------------------------
-- Aktualisierungen: answered, unreviewed requests join the existing queue
-- ---------------------------------------------------------------------
-- Same function as before (20261101100000) with one new column,
-- information_responses: [{request_id, answered_at}] of the applicant's
-- answered, unresolved requests. Such an applicant is listed (even without
-- documents or workflow status) and needs review. The document Nachreichung
-- part (items .. manual) is unchanged.
drop function public.office_get_document_update_queue(public.branch_enum);

create function public.office_get_document_update_queue(
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  needs_review boolean,
  notification_failed boolean,
  last_activity_at timestamptz,
  documents jsonb,
  workflow_status text,
  information_responses jsonb
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with items as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      req.id as requirement_id,
      req.document_type,
      cur.status as cur_status,
      cur.uploaded_at as cur_uploaded_at,
      cur.rejected_at as cur_rejected_at,
      rq.created_at as request_at,
      rq.status as request_status,
      rq.last_attempt_at as request_attempt_at,
      pred.rejected_at as pred_rejected_at,
      public.internal_requirement_manually_closed(req.id) as manually_closed
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements req on req.applicant_id = a.id
    left join lateral (
      select
        case when d.status = 'verified' and ck.decision = 'rejected' then 'rejected'::public.document_status_enum
             else d.status end as status,
        d.uploaded_at,
        case when d.status = 'verified' and ck.decision = 'rejected' then ck.checked_at
             else d.rejected_at end as rejected_at
      from public.applicant_documents d
      left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
      where d.requirement_id = req.id
        and d.status in ('uploaded', 'rejected', 'verified')
      order by d.uploaded_at desc, d.created_at desc
      limit 1
    ) cur on true
    left join lateral (
      select r.created_at, r.status, r.last_attempt_at
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'office_missing_documents_request'
        and req.document_type = any(r.missing_document_types)
      order by r.created_at desc
      limit 1
    ) rq on true
    left join lateral (
      select max(d.rejected_at) as rejected_at
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'superseded'
        and d.rejected_at is not null
    ) pred on true
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and not public.is_retired_document_type(req.document_type)
      and cur.status is distinct from 'verified'
  ),
  classified as (
    select
      i.*,
      case
        when i.cur_status = 'rejected' then 'waiting'
        when i.cur_status is null and i.request_at is not null then 'waiting'
        when i.cur_status = 'uploaded'
             and (i.request_at < i.cur_uploaded_at or i.pred_rejected_at is not null)
          then 'submitted'
        else null
      end as state
    from items i
  ),
  listed as (
    select
      c.*,
      (c.state = 'waiting'
        and (c.request_status = 'failed'
             or (c.request_status = 'claimed'
                 and c.request_attempt_at < now() - interval '30 minutes'))) as failed,
      case
        when c.state = 'submitted' then c.cur_uploaded_at
        else greatest(c.cur_rejected_at, c.request_at)
      end as since
    from classified c
    where c.state is not null
      -- Office closed this Nachreichung by hand: it is no longer outstanding.
      and not (c.state = 'waiting' and c.manually_closed)
  ),
  agg as (
    select
      l.applicant_id,
      l.first_name,
      l.last_name,
      bool_or(l.state = 'submitted') as needs_review,
      bool_or(l.failed) as notification_failed,
      max(l.since) as last_activity_at,
      jsonb_agg(
        jsonb_build_object(
          'requirement_id', l.requirement_id,
          'document_type', l.document_type,
          'state', l.state,
          'notification_failed', l.failed,
          'since', l.since
        )
        order by (l.state = 'submitted') desc, l.since desc nulls last, l.document_type
      ) as documents
    from listed l
    group by l.applicant_id, l.first_name, l.last_name
  ),
  manual as (
    select a.id as applicant_id, p.first_name, p.last_name,
           w.status::text as status, w.updated_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and w.status in ('missing_info_requested', 'supplied')
  ),
  base as (
    select
      coalesce(g.applicant_id, m.applicant_id) as applicant_id,
      coalesce(g.first_name, m.first_name) as first_name,
      coalesce(g.last_name, m.last_name) as last_name,
      coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false) as needs_review,
      coalesce(g.notification_failed, false) as notification_failed,
      greatest(g.last_activity_at, m.updated_at) as last_activity_at,
      coalesce(g.documents, '[]'::jsonb) as documents,
      m.status as workflow_status
    from agg g
    full join manual m on m.applicant_id = g.applicant_id
  ),
  responses as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      max(r.answered_at) as last_answered_at,
      jsonb_agg(
        jsonb_build_object('request_id', r.id, 'answered_at', r.answered_at)
        order by r.answered_at desc, r.id
      ) as items
    from public.applicant_information_requests r
    join public.applicants a on a.id = r.applicant_id
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and r.answered_at is not null
      and r.resolved_at is null
    group by a.id, p.first_name, p.last_name
  )
  select q.*
  from (
    select
      coalesce(b.applicant_id, s.applicant_id) as applicant_id,
      coalesce(b.first_name, s.first_name) as first_name,
      coalesce(b.last_name, s.last_name) as last_name,
      coalesce(b.needs_review, false) or s.applicant_id is not null as needs_review,
      coalesce(b.notification_failed, false) as notification_failed,
      greatest(b.last_activity_at, s.last_answered_at) as last_activity_at,
      coalesce(b.documents, '[]'::jsonb) as documents,
      b.workflow_status,
      coalesce(s.items, '[]'::jsonb) as information_responses
    from base b
    full join responses s on s.applicant_id = b.applicant_id
  ) q
  order by q.needs_review desc,
           q.notification_failed desc,
           q.last_activity_at desc nulls last,
           q.applicant_id;
end;
$$;

revoke all on function public.office_get_document_update_queue(public.branch_enum) from public;
revoke all on function public.office_get_document_update_queue(public.branch_enum) from anon;
revoke all on function public.office_get_document_update_queue(public.branch_enum) from authenticated;
grant execute on function public.office_get_document_update_queue(public.branch_enum) to service_role;
