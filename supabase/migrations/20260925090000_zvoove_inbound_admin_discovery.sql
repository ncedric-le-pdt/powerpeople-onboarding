-- Zvoove integration — administrative historical-candidate discovery
-- (Ticket T10).
--
-- Purpose: allow a deliberately selected Zvoove candidate resource id
-- that predates the polling checkpoint (so it can never appear in a
-- changelog window) to enter the SAME existing, unmodified inbound
-- processing pipeline — without fabricating an applicant, a
-- zvoove_links row, or any inbound-candidate state directly, and
-- without a second import path. This migration adds exactly one new
-- durable-state entry point (a `discovered` row) plus the provenance
-- columns needed to distinguish how that row got there; everything
-- downstream (zvoove_inbound_claim_candidate, the full GET, office
-- mapping, Personalnummer resolution, zvoove_inbound_import_candidate)
-- is completely untouched by this migration.

-- ---------------------------------------------------------------------
-- 1) Provenance columns on zvoove_inbound_candidates
-- ---------------------------------------------------------------------
-- `discovery_source` defaults to 'changelog' so the existing, unmodified
-- zvoove_inbound_discover_candidate() — which never names this column
-- in its own INSERT — continues to produce correctly-classified rows
-- with zero code change on its part.
--
-- `discovery_actor`/`discovery_reason` are deliberately plain text, not
-- a foreign key to office_users: this operation has no authenticated
-- Office session behind it (service_role-only, invoked by direct
-- operator script access today), so a real user identity does not
-- exist to attach. These columns are an audit/provenance descriptor —
-- "what/why triggered this administrative discovery" — not a claim
-- about which authenticated human executed it. A future ticket that
-- exposes this through an authenticated Office UI can add real
-- office_user_id-based provenance alongside this column then; doing so
-- now would be modeling an identity guarantee this ticket cannot
-- actually provide.
alter table public.zvoove_inbound_candidates
  add column discovery_source text not null default 'changelog'
    check (discovery_source in ('changelog', 'administrative'));

alter table public.zvoove_inbound_candidates
  add column discovery_actor text;

alter table public.zvoove_inbound_candidates
  add column discovery_reason text;

-- Durable, enforced pairing — not merely a convention the RPC below
-- happens to follow: a changelog-discovered row can never carry
-- spurious actor/reason values, and an administrative row can never be
-- missing them, regardless of what inserts it in the future.
alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_discovery_provenance_check
  check (
    (discovery_source = 'changelog' and discovery_actor is null and discovery_reason is null)
    or
    (discovery_source = 'administrative' and discovery_actor is not null and discovery_reason is not null)
  );

grant select (discovery_source, discovery_actor, discovery_reason)
on public.zvoove_inbound_candidates
to service_role;

-- ---------------------------------------------------------------------
-- 2) zvoove_inbound_admin_discover_candidate
-- ---------------------------------------------------------------------
-- The only new entry point. Inserts exactly one `discovered` row — the
-- same durable work-item state the real changelog path produces — and
-- nothing else. Never touches zvoove_inbound_checkpoint, never requires
-- an ingestion lease/claim token (that fencing exists to serialize
-- concurrent *pollers* racing the same changelog window; a single
-- deliberate administrative insert has no such race to fence against),
-- never creates an applicant or zvoove_links row directly, never calls
-- Zvoove. The existing, unmodified processing pass
-- (runZvooveInboundProcessingPass, which scans generically for rows in
-- discovered/processing_failed/import_failed regardless of how they
-- got there) picks up the resulting row on its next normal scheduled
-- tick and performs the real GET/office-mapping/Personalnummer-
-- resolution/import — identically to any changelog-discovered
-- candidate.
--
-- Resource-id validation is strict lexical matching, not a numeric
-- cast: the application's own established contract (changelog-service's
-- z.number().int() candidateId, converted via String(candidateId) in
-- ingestion-service.ts before ever reaching this text column) means a
-- valid resource id is always exactly the decimal-digit string form of
-- a positive integer — no sign, no decimal point, no leading zero, no
-- surrounding whitespace. `^[1-9][0-9]*$` matches exactly that and
-- nothing else; deliberately not a cast to integer/bigint, which would
-- both risk overflow on an adversarial input and misrepresent a column
-- this application always treats as an opaque string, never a number
-- to compute with. The pattern intentionally excludes "0" — no real
-- Zvoove candidate id has ever been observed to be zero-valued, and
-- this is a one-line change to revisit if that assumption ever proves
-- wrong. No btrim() is applied before matching: surrounding whitespace
-- is a malformed identifier, not a formatting nicety, and must be
-- rejected outright rather than silently normalized into a different
-- identity than what was actually typed/pasted.
create function public.zvoove_inbound_admin_discover_candidate(
  p_zvoove_resource_id text,
  p_actor text,
  p_reason text
)
returns table (
  id uuid,
  zvoove_resource_id text,
  status text,
  already_existed boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trimmed_actor text;
  v_trimmed_reason text;
  v_result_id uuid;
  v_result_resource_id text;
  v_result_status text;
begin
  if p_zvoove_resource_id is null or p_zvoove_resource_id !~ '^[1-9][0-9]*$' then
    raise exception 'zvoove resource id must be a positive decimal integer string with no surrounding whitespace' using errcode = 'P0004';
  end if;

  v_trimmed_actor := btrim(p_actor);
  if v_trimmed_actor is null or v_trimmed_actor = '' then
    raise exception 'actor is required for administrative discovery' using errcode = 'P0004';
  end if;

  v_trimmed_reason := btrim(p_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'reason is required for administrative discovery' using errcode = 'P0004';
  end if;

  insert into public.zvoove_inbound_candidates
    (zvoove_resource_id, status, discovery_source, discovery_actor, discovery_reason)
  values
    (p_zvoove_resource_id, 'discovered', 'administrative', v_trimmed_actor, v_trimmed_reason)
  on conflict on constraint zvoove_inbound_candidates_resource_id_key do nothing
  returning zvoove_inbound_candidates.id, zvoove_inbound_candidates.zvoove_resource_id, zvoove_inbound_candidates.status
  into v_result_id, v_result_resource_id, v_result_status;

  if found then
    return query select v_result_id, v_result_resource_id, v_result_status, false;
    return;
  end if;

  -- Already exists, in any status (including a terminal one like
  -- imported or candidate_not_found) — report its current, real,
  -- untouched identity/status. Never mutated, never re-claimed, never
  -- have its provenance overwritten.
  select c.id, c.zvoove_resource_id, c.status
  into v_result_id, v_result_resource_id, v_result_status
  from public.zvoove_inbound_candidates c
  where c.zvoove_resource_id = p_zvoove_resource_id;

  return query select v_result_id, v_result_resource_id, v_result_status, true;
end;
$$;

revoke all on function public.zvoove_inbound_admin_discover_candidate(text, text, text) from public;
revoke all on function public.zvoove_inbound_admin_discover_candidate(text, text, text) from anon;
revoke all on function public.zvoove_inbound_admin_discover_candidate(text, text, text) from authenticated;
grant execute on function public.zvoove_inbound_admin_discover_candidate(text, text, text) to service_role;
