-- BEL-P9: export ledger and audited policy for uploading the finalized Belehrungsnachweis PDF to the
-- employee's zvoove file store (Personalakte).
--
-- Additive only: two new tables and new functions; no existing object is altered, so the currently
-- deployed application is unaffected and the new application tolerates an empty ledger.
--
-- Independent of the OSH export (belehrung_osh_exports): separate ledger, state, retries and audit trail.
--
-- Ledger: exactly one row per completion document (UNIQUE document_id) = one upload per finalized
-- document / cycle. zvoove has no DELETE and no idempotency key, so every state transition goes through a
-- SECURITY DEFINER function that checks the current status and the claim token.
--
-- State machine
--   pending ──claim──> in_flight ──finalize──> exported            (zvoove file identity recorded)
--      ^                  ├──fail('failed')──> failed ──claim (attempts < max)──> in_flight
--      └ (enqueue)        └──fail('reconciliation_required')──┐
--   in_flight older than the stale window ──sweep──> reconciliation_required   (the worker may have died
--                                                     AFTER the upload: never retried blindly)
--   reconciliation_required ──finalize(no token; caller proved a byte-identical remote copy)──> exported
-- 'failed' means the upload certainly did not happen. Anything uncertain is reconciliation_required and is
-- never re-sent automatically. A pending row that cannot be sent yet (identity not matching, person still a
-- candidate) keeps status 'pending' and records a closed block_reason; it is re-evaluated on every run.
--
-- Destination (owner decision, Package 3): the PDF goes through the documented employee file upload
-- (POST /v1/employees/{id}/files). That endpoint has NO field to target an existing Kontakt and none to set a
-- Kontakt type: the only classification input is DocumentCategoryId. The approved destination is therefore the
-- pair (kind, category): kind 'pe' (Personalunterlagen Eintritt) is the preference, kind 'si' (Sicherheit /
-- Datenschutz) the approved alternative when PE classification is not achievable. Exactly ONE destination is
-- active at a time, chosen by the owner with an audited statement; the code never picks or switches it, and a
-- claim snapshots (kind, category) on the row, so an uncertain upload is only ever reconciled against the
-- destination it was sent to and never retried somewhere else.
--
-- Policy (audited, insert-only): the go-live cutoff and the approved destination (kind + zvoove document category).
--   * No cutoff recorded -> nothing is enqueued. Only documents finalized AND submitted at or after the
--     cutoff are ever enqueued: there is no automatic backfill of historical PDFs.
--   * The cutoff can only move forward and may not lie more than one hour in the past.
--   * No approved destination -> the job refuses to upload. The category is never defaulted or guessed.
--   * Both are recorded only together with an exact approval sentence, with actor and database time.
--
-- Security: RLS on, no policy, every default privilege revoked; service_role may SELECT only, writes go
-- through the functions below.

create table public.belehrung_pe_policy_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null check (event_type in ('cutoff_set', 'destination_approved')),
  cutoff_at timestamptz,
  category_id text,
  destination_kind text check (destination_kind is null or destination_kind in ('pe', 'si')),
  actor text not null check (length(btrim(actor)) > 0),
  statement text not null check (length(btrim(statement)) > 0),
  created_at timestamptz not null default now(),
  constraint belehrung_pe_policy_events_shape check (
    (event_type = 'cutoff_set' and cutoff_at is not null and category_id is null and destination_kind is null)
    or (event_type = 'destination_approved' and cutoff_at is null
        and category_id is not null and category_id ~ '^[A-Za-z0-9_-]{1,20}$'
        and destination_kind is not null)
  )
);

create index idx_belehrung_pe_policy_events_type_created
  on public.belehrung_pe_policy_events (event_type, created_at desc);

create function public.guard_belehrung_pe_policy_event_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a BEL-P9 policy event is immutable audit evidence' using errcode = 'P0006';
end;
$$;

create trigger belehrung_pe_policy_events_no_change
  before update or delete on public.belehrung_pe_policy_events
  for each row execute function public.guard_belehrung_pe_policy_event_immutable();
create trigger belehrung_pe_policy_events_no_truncate
  before truncate on public.belehrung_pe_policy_events
  for each statement execute function public.guard_belehrung_pe_policy_event_immutable();

alter table public.belehrung_pe_policy_events enable row level security;
revoke all on table public.belehrung_pe_policy_events from public, anon, authenticated, service_role;
grant select on public.belehrung_pe_policy_events to service_role;

create table public.belehrung_pe_exports (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null unique
    references public.belehrung_completion_documents (id) on delete restrict,
  submission_id uuid not null
    references public.belehrung_submissions (id) on delete restrict,
  applicant_id uuid not null
    references public.applicants (id) on delete restrict,
  status text not null default 'pending'
    check (status in ('pending', 'in_flight', 'exported', 'failed', 'reconciliation_required')),
  -- Closed vocabulary of why a pending row cannot be sent yet; null when nothing blocks it.
  block_reason text
    check (block_reason is null or block_reason in (
      'identity_not_matching', 'identity_transition_evidence_required', 'identity_not_recorded',
      'identity_unavailable', 'document_unreadable', 'file_too_large', 'employee_unresolved',
      -- the shared verified employee resolver (live Personalnummer check against zvoove)
      'identity_mismatch', 'identity_unverified', 'identity_name_match_unconfirmed', 'identity_unresolvable')),
  blocked_at timestamptz,
  -- Snapshot of what the latest claim sent.
  zvoove_employee_id text,
  category_id text,
  -- The destination kind the latest claim sent to; always set together with category_id.
  destination_kind text check (destination_kind is null or destination_kind in ('pe', 'si')),
  pdf_sha256 text check (pdf_sha256 is null or pdf_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer check (byte_size is null or byte_size > 0),
  request_fingerprint text check (request_fingerprint is null or request_fingerprint ~ '^[0-9a-f]{64}$'),
  -- zvoove file identity (set when exported, or when an uncertain upload answered with one).
  zvoove_contact_id integer,
  zvoove_contact_db_id integer,
  attempts integer not null default 0 check (attempts >= 0),
  last_error_code text,
  claim_token uuid,
  claimed_at timestamptz,
  exported_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint belehrung_pe_exports_destination_pair check ((category_id is null) = (destination_kind is null)),
  constraint belehrung_pe_exports_contact_pair check ((zvoove_contact_id is null) = (zvoove_contact_db_id is null)),
  constraint belehrung_pe_exports_exported_consistency check (
    (status = 'exported') = (zvoove_contact_id is not null and exported_at is not null)
  ),
  constraint belehrung_pe_exports_in_flight_consistency check (
    (status = 'in_flight') = (claim_token is not null and claimed_at is not null)
  ),
  constraint belehrung_pe_exports_block_only_pending check (block_reason is null or status = 'pending')
);

create index idx_belehrung_pe_exports_status on public.belehrung_pe_exports (status);
create index idx_belehrung_pe_exports_applicant on public.belehrung_pe_exports (applicant_id);

create trigger set_belehrung_pe_exports_updated_at
  before update on public.belehrung_pe_exports
  for each row execute function set_updated_at();

alter table public.belehrung_pe_exports enable row level security;
revoke all on table public.belehrung_pe_exports from public, anon, authenticated, service_role;
grant select on public.belehrung_pe_exports to service_role;

-- ---------------------------------------------------------------------
-- policy: current effective values
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_policy()
returns table (
  cutoff_at timestamptz, cutoff_set_by text, cutoff_set_at timestamptz,
  category_id text, destination_kind text, destination_approved_by text, destination_approved_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select c.cutoff_at, c.actor, c.created_at, d.category_id, d.destination_kind, d.actor, d.created_at
    from (select 1) x
    left join lateral (
      select e.cutoff_at, e.actor, e.created_at from public.belehrung_pe_policy_events e
       where e.event_type = 'cutoff_set' order by e.created_at desc, e.id desc limit 1) c on true
    left join lateral (
      select e.category_id, e.destination_kind, e.actor, e.created_at from public.belehrung_pe_policy_events e
       where e.event_type = 'destination_approved' order by e.created_at desc, e.id desc limit 1) d on true;
$$;

-- ---------------------------------------------------------------------
-- policy: set the go-live cutoff (forward only, exact approval sentence)
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_set_cutoff(
  p_cutoff timestamptz,
  p_actor text,
  p_statement text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cutoff timestamptz;
  v_prev timestamptz;
  v_expected text;
begin
  if p_cutoff is null or p_actor is null or length(btrim(p_actor)) = 0 or p_statement is null then
    raise exception 'invalid cutoff input' using errcode = 'P0004';
  end if;
  v_cutoff := date_trunc('second', p_cutoff);
  v_expected := 'Ich setze den Go-Live-Stichtag für den Belehrungsnachweis auf '
    || to_char(v_cutoff at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  if p_statement <> v_expected then
    raise exception 'the approval statement does not match' using errcode = 'P0011';
  end if;
  if v_cutoff < pg_catalog.now() - interval '1 hour' then
    raise exception 'the cutoff may not lie in the past (that would be a backfill)' using errcode = 'P0012';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(hashtext('belehrung_pe_policy'));
  select e.cutoff_at into v_prev from public.belehrung_pe_policy_events e
   where e.event_type = 'cutoff_set' order by e.created_at desc, e.id desc limit 1;
  if v_prev is not null and v_cutoff < v_prev then
    raise exception 'the cutoff can only move forward' using errcode = 'P0012';
  end if;
  insert into public.belehrung_pe_policy_events (event_type, cutoff_at, actor, statement)
  values ('cutoff_set', v_cutoff, btrim(p_actor), p_statement);
  return v_cutoff;
end;
$$;

-- ---------------------------------------------------------------------
-- policy: approve the destination (zvoove document category)
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_approve_destination(
  p_kind text,
  p_category text,
  p_actor text,
  p_statement text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_kind is null or p_kind not in ('pe', 'si')
     or p_category is null or p_category !~ '^[A-Za-z0-9_-]{1,20}$'
     or p_actor is null or length(btrim(p_actor)) = 0 or p_statement is null then
    raise exception 'invalid destination input' using errcode = 'P0004';
  end if;
  if p_statement <> 'Ich genehmige die Ablage des Belehrungsnachweises als Kontakt ' || upper(p_kind)
                    || ' in der zvoove-Dokumentenart ' || p_category then
    raise exception 'the approval statement does not match' using errcode = 'P0011';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(hashtext('belehrung_pe_policy'));
  insert into public.belehrung_pe_policy_events (event_type, category_id, destination_kind, actor, statement)
  values ('destination_approved', p_category, p_kind, btrim(p_actor), p_statement);
end;
$$;

-- ---------------------------------------------------------------------
-- enqueue: one 'pending' row per finalized document that has none yet AND was finalized and submitted at
-- or after the cutoff. No cutoff -> nothing. Never touches an older document.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_enqueue()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cutoff timestamptz;
  v_count integer;
begin
  select e.cutoff_at into v_cutoff from public.belehrung_pe_policy_events e
   where e.event_type = 'cutoff_set' order by e.created_at desc, e.id desc limit 1;
  if v_cutoff is null then
    return 0;
  end if;

  with ins as (
    insert into public.belehrung_pe_exports (document_id, submission_id, applicant_id)
    select d.id, d.submission_id, d.applicant_id
      from public.belehrung_completion_documents d
      join public.belehrung_submissions s on s.id = d.submission_id
     where d.status = 'finalized'
       and d.identity_basis = 'recorded'
       and d.generated_at >= v_cutoff
       and s.submitted_at >= v_cutoff
    on conflict (document_id) do nothing
    returning 1
  )
  select count(*) into v_count from ins;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- note_block: a pending row cannot be sent yet. Status stays pending; the closed reason is shown in Office.
-- p_reason null clears it. Only for a pending row.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_note_block(p_export_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.belehrung_pe_exports e
     set block_reason = p_reason,
         blocked_at = case when p_reason is null then null else coalesce(e.blocked_at, now()) end
   where e.id = p_export_id and e.status = 'pending';
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'PE export is not pending' using errcode = 'P0003';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- claim: atomic pending|failed -> in_flight
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_claim(
  p_export_id uuid,
  p_zvoove_employee_id text,
  p_destination_kind text,
  p_category_id text,
  p_pdf_sha256 text,
  p_byte_size integer,
  p_request_fingerprint text,
  p_max_attempts integer
)
returns table (claim_token uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token uuid := gen_random_uuid();
begin
  if p_zvoove_employee_id is null or p_zvoove_employee_id !~ '^[0-9]+$'
     or p_destination_kind is null or p_destination_kind not in ('pe', 'si')
     or p_category_id is null or p_category_id !~ '^[A-Za-z0-9_-]{1,20}$'
     or p_pdf_sha256 is null or p_pdf_sha256 !~ '^[0-9a-f]{64}$'
     or p_byte_size is null or p_byte_size < 1
     or p_request_fingerprint is null or p_request_fingerprint !~ '^[0-9a-f]{64}$'
     or p_max_attempts is null or p_max_attempts < 1 then
    raise exception 'invalid PE export claim input' using errcode = 'P0004';
  end if;

  return query
  update public.belehrung_pe_exports e
     set status = 'in_flight',
         claim_token = v_token,
         claimed_at = now(),
         attempts = e.attempts + 1,
         zvoove_employee_id = p_zvoove_employee_id,
         category_id = p_category_id,
         destination_kind = p_destination_kind,
         pdf_sha256 = p_pdf_sha256,
         byte_size = p_byte_size,
         request_fingerprint = p_request_fingerprint,
         block_reason = null,
         blocked_at = null,
         last_error_code = null
   where e.id = p_export_id
     and (e.status = 'pending' or (e.status = 'failed' and e.attempts < p_max_attempts))
  returning v_token;
end;
$$;

-- ---------------------------------------------------------------------
-- finalize: in_flight (matching token) -> exported; or, with a null token, reconciliation_required ->
-- exported (the caller proved a byte-identical remote copy).
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_finalize(
  p_export_id uuid,
  p_claim_token uuid,
  p_contact_id integer,
  p_contact_db_id integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_contact_id is null or p_contact_db_id is null then
    raise exception 'zvoove file identity required' using errcode = 'P0004';
  end if;

  update public.belehrung_pe_exports e
     set status = 'exported',
         zvoove_contact_id = p_contact_id,
         zvoove_contact_db_id = p_contact_db_id,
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
    raise exception 'PE export is not in a finalizable state' using errcode = 'P0003';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- fail: in_flight (matching token) -> failed | reconciliation_required. A file identity the uncertain upload
-- answered with may be recorded, so a later reconciliation verifies exactly that file.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_fail(
  p_export_id uuid,
  p_claim_token uuid,
  p_status text,
  p_error_code text,
  p_contact_id integer default null,
  p_contact_db_id integer default null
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
     or p_error_code is null or length(btrim(p_error_code)) = 0
     or ((p_contact_id is null) <> (p_contact_db_id is null))
     or (p_contact_id is not null and p_status <> 'reconciliation_required') then
    raise exception 'invalid PE export failure input' using errcode = 'P0004';
  end if;

  update public.belehrung_pe_exports e
     set status = p_status,
         last_error_code = p_error_code,
         zvoove_contact_id = coalesce(p_contact_id, e.zvoove_contact_id),
         zvoove_contact_db_id = coalesce(p_contact_db_id, e.zvoove_contact_db_id),
         claim_token = null,
         claimed_at = null
   where e.id = p_export_id
     and e.status = 'in_flight'
     and e.claim_token = p_claim_token;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'PE export is not in flight under this claim' using errcode = 'P0003';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- sweep: an in_flight claim older than the window may have uploaded: reconciliation_required, never a retry.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_pe_sweep_stale(p_stale_minutes integer)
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
  update public.belehrung_pe_exports e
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
    'guard_belehrung_pe_policy_event_immutable()',
    'internal_belehrung_pe_policy()',
    'internal_belehrung_pe_set_cutoff(timestamptz, text, text)',
    'internal_belehrung_pe_approve_destination(text, text, text, text)',
    'internal_belehrung_pe_enqueue()',
    'internal_belehrung_pe_note_block(uuid, text)',
    'internal_belehrung_pe_claim(uuid, text, text, text, text, integer, text, integer)',
    'internal_belehrung_pe_finalize(uuid, uuid, integer, integer)',
    'internal_belehrung_pe_fail(uuid, uuid, text, text, integer, integer)',
    'internal_belehrung_pe_sweep_stale(integer)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
    if f not like 'guard_%' then
      execute format('grant execute on function public.%s to service_role', f);
    end if;
  end loop;
end $$;
