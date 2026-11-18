-- BEL-P5: export ledger for Belehrung dates sent to zvoove employee OSH records.
--
-- One row per (submission, training): the UNIQUE constraint is the database guarantee that a duplicate
-- cannot even be recorded, so the job can never POST the same period twice from two rows. zvoove OSH has
-- no DELETE and no idempotency key, so a duplicate POST is irreversible; every state transition therefore
-- goes through a SECURITY DEFINER function that checks the current status and the claim token.
--
-- State machine
--   pending ──claim──> in_flight ──finalize──> exported            (zvoove OSH id recorded)
--      ^                  ├──fail('failed')──> failed ──claim (attempts < max)──> in_flight
--      └ (enqueue)        └──fail('reconciliation_required')──┐
--   in_flight older than the stale window ──sweep──> reconciliation_required   (the worker may have
--                                                     died AFTER the POST: never retried blindly)
--   reconciliation_required ──finalize(no token; caller proved an EXACT remote match)──> exported
-- 'failed' means the write certainly did not happen (pre-POST read failed, or zvoove rejected the request
-- before persisting it); anything uncertain is reconciliation_required and is never re-sent automatically.
--
-- Intended dates: valid_from = the pass date (Europe/Berlin calendar day of passed_at), valid_to = the
-- renewal due date, both taken from the immutable submission. No file and no notes are sent (pending
-- business decision), so none are stored here.
--
-- Security: RLS on, no policy, every default privilege revoked; service_role may SELECT only, writes go
-- through the functions below.

create table public.belehrung_osh_exports (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null
    references public.belehrung_submissions (id) on delete restrict,
  applicant_id uuid not null
    references public.applicants (id) on delete restrict,
  training text not null
    check (training in ('sicherheit', 'folgebelehrung')),
  valid_from date not null,
  valid_to date not null,
  status text not null default 'pending'
    check (status in ('pending', 'in_flight', 'exported', 'failed', 'reconciliation_required')),
  -- Snapshot of the validated mapping and the zvoove employee used by the latest claim.
  osh_type text
    check (osh_type is null or osh_type in ('safety', 'health')),
  osh_key text,
  zvoove_employee_id text,
  zvoove_osh_id integer,
  -- sha256 of the canonical request (employee id + body) of the latest claim.
  request_fingerprint text
    check (request_fingerprint is null or request_fingerprint ~ '^[0-9a-f]{64}$'),
  attempts integer not null default 0 check (attempts >= 0),
  last_error_code text,
  claim_token uuid,
  claimed_at timestamptz,
  exported_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint belehrung_osh_exports_submission_training_key unique (submission_id, training),
  constraint belehrung_osh_exports_dates_ordered check (valid_to >= valid_from),
  constraint belehrung_osh_exports_exported_consistency check (
    (status = 'exported') = (zvoove_osh_id is not null and exported_at is not null)
  ),
  constraint belehrung_osh_exports_in_flight_consistency check (
    (status = 'in_flight') = (claim_token is not null and claimed_at is not null)
  )
);

create index idx_belehrung_osh_exports_status on public.belehrung_osh_exports (status);
create index idx_belehrung_osh_exports_applicant on public.belehrung_osh_exports (applicant_id);

create trigger set_belehrung_osh_exports_updated_at
  before update on public.belehrung_osh_exports
  for each row execute function set_updated_at();

alter table public.belehrung_osh_exports enable row level security;

revoke all on table public.belehrung_osh_exports from public;
revoke all on table public.belehrung_osh_exports from anon;
revoke all on table public.belehrung_osh_exports from authenticated;
revoke all on table public.belehrung_osh_exports from service_role;

grant select on public.belehrung_osh_exports to service_role;

-- ---------------------------------------------------------------------
-- enqueue: one 'pending' row per (submission, training) that has none yet.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_enqueue()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  with src as (
    select s.id as submission_id, s.applicant_id, 'sicherheit'::text as training,
           (s.sicherheit_passed_at at time zone 'Europe/Berlin')::date as valid_from,
           s.sicherheit_renewal_due_on as valid_to
      from public.belehrung_submissions s
    union all
    select s.id, s.applicant_id, 'folgebelehrung',
           (s.folgebelehrung_passed_at at time zone 'Europe/Berlin')::date,
           s.folgebelehrung_renewal_due_on
      from public.belehrung_submissions s
  ), ins as (
    insert into public.belehrung_osh_exports (submission_id, applicant_id, training, valid_from, valid_to)
    select submission_id, applicant_id, training, valid_from, valid_to
      from src
     where valid_to >= valid_from
    on conflict (submission_id, training) do nothing
    returning 1
  )
  select count(*) into v_count from ins;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- claim: atomic pending|failed -> in_flight. Returns the claim token, or no row when the row is not
-- claimable (already claimed, exported, awaiting reconciliation, attempts exhausted).
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_claim(
  p_export_id uuid,
  p_osh_type text,
  p_osh_key text,
  p_zvoove_employee_id text,
  p_request_fingerprint text,
  p_max_attempts integer
)
returns table (claim_token uuid, valid_from date, valid_to date, training text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token uuid := gen_random_uuid();
begin
  if p_osh_type is null or p_osh_type not in ('safety', 'health')
     or p_osh_key is null or length(btrim(p_osh_key)) not between 1 and 10
     or p_zvoove_employee_id is null or p_zvoove_employee_id !~ '^[0-9]+$'
     or p_request_fingerprint is null or p_request_fingerprint !~ '^[0-9a-f]{64}$'
     or p_max_attempts is null or p_max_attempts < 1 then
    raise exception 'invalid OSH export claim input' using errcode = 'P0004';
  end if;

  return query
  update public.belehrung_osh_exports e
     set status = 'in_flight',
         claim_token = v_token,
         claimed_at = now(),
         attempts = e.attempts + 1,
         osh_type = p_osh_type,
         osh_key = p_osh_key,
         zvoove_employee_id = p_zvoove_employee_id,
         request_fingerprint = p_request_fingerprint,
         last_error_code = null
   where e.id = p_export_id
     and (e.status = 'pending' or (e.status = 'failed' and e.attempts < p_max_attempts))
  returning v_token, e.valid_from, e.valid_to, e.training;
end;
$$;

-- ---------------------------------------------------------------------
-- finalize: in_flight (matching token) -> exported; or, with a null token, reconciliation_required ->
-- exported (the caller proved an exact remote match).
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_finalize(
  p_export_id uuid,
  p_claim_token uuid,
  p_zvoove_osh_id integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_zvoove_osh_id is null then
    raise exception 'zvoove OSH id required' using errcode = 'P0004';
  end if;

  update public.belehrung_osh_exports e
     set status = 'exported',
         zvoove_osh_id = p_zvoove_osh_id,
         exported_at = now(),
         claim_token = null,
         claimed_at = null,
         last_error_code = null
   where e.id = p_export_id
     and (
       (p_claim_token is not null and e.status = 'in_flight' and e.claim_token = p_claim_token)
       or (p_claim_token is null and e.status = 'reconciliation_required')
     );
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'OSH export is not in a finalizable state' using errcode = 'P0003';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- fail: in_flight (matching token) -> failed | reconciliation_required.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_fail(
  p_export_id uuid,
  p_claim_token uuid,
  p_status text,
  p_error_code text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_status is null or p_status not in ('failed', 'reconciliation_required')
     or p_error_code is null or length(btrim(p_error_code)) = 0 then
    raise exception 'invalid OSH export failure input' using errcode = 'P0004';
  end if;

  update public.belehrung_osh_exports e
     set status = p_status,
         last_error_code = p_error_code,
         claim_token = null,
         claimed_at = null
   where e.id = p_export_id
     and e.status = 'in_flight'
     and e.claim_token = p_claim_token;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'OSH export is not in flight under this claim' using errcode = 'P0003';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- sweep: an in_flight claim older than the window belonged to a worker that may have died after the
-- POST. It is NEVER retried: it becomes reconciliation_required.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_sweep_stale(p_stale_minutes integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_stale_minutes is null or p_stale_minutes < 1 then
    raise exception 'invalid stale window' using errcode = 'P0004';
  end if;
  update public.belehrung_osh_exports e
     set status = 'reconciliation_required',
         last_error_code = 'stale_claim',
         claim_token = null,
         claimed_at = null
   where e.status = 'in_flight'
     and e.claimed_at < now() - make_interval(mins => p_stale_minutes);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'internal_belehrung_osh_enqueue()',
    'internal_belehrung_osh_claim(uuid, text, text, text, text, integer)',
    'internal_belehrung_osh_finalize(uuid, uuid, integer)',
    'internal_belehrung_osh_fail(uuid, uuid, text, text)',
    'internal_belehrung_osh_sweep_stale(integer)'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('revoke all on function public.%s from anon', f);
    execute format('revoke all on function public.%s from authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
