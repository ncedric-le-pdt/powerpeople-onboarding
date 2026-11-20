-- BEL-P5b: verifiable, explicit approval of the zvoove OSH mapping.
-- Additive on top of 20261119200000 (belehrung_osh_mappings, BEL-P4) and
-- 20261119210000 (belehrung_osh_exports, BEL-P5).
--
-- Why. BEL-P4 let application code store a mapping (Belehrung training -> zvoove
-- OSH catalog entry) in one step with a free-text `validated_by`, and silently
-- replace a mapping that was already in use. A wrong mapping makes the export
-- write wrong records into zvoove, and zvoove has no DELETE. So:
--
--   * Activating a mapping is a TWO-STEP, audited action:
--       propose  a catalog entry read from zvoove (type, key, name) is recorded
--                with a hash of that entry, who proposed it and when;
--       approve  a second, explicit call that names the proposal, repeats the
--                catalog entry as read AGAIN at approval time (it must still be
--                identical) and carries the approver's sentence verbatim:
--                  'Ich genehmige die Zuordnung <training> -> <type> <key> (<catalog name>)'
--                Only then is the mapping row written.
--   * Every step is an immutable row in belehrung_osh_mapping_events (no update,
--     delete or truncate). The mapping row points at its approval event, so
--     "who approved exactly this key, when, against which catalog entry" is
--     always answerable. A revocation is an event as well.
--   * The old single-step function internal_belehrung_osh_mapping_validate is
--     dropped: there is no remaining way to create a mapping row except the
--     approval function. An existing mapping is never replaced silently: it has
--     to be revoked first, which stops its export immediately.
--
-- What the audit can and cannot prove: it records the approver NAME the operator
-- supplied (there is no individual login on the internal operator route), the
-- timestamp from the database clock, the exact catalog entry and its hash. It is
-- a tamper-evident record of the decision, not an identity check.

-- ---------------------------------------------------------------------
-- 1) Append-only audit trail
-- ---------------------------------------------------------------------
create table public.belehrung_osh_mapping_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null
    check (event_type in ('proposed', 'approved', 'revoked')),
  training text not null
    check (training in ('sicherheit', 'folgebelehrung')),
  osh_type text not null
    check (osh_type in ('safety', 'health')),
  osh_key text not null
    check (length(btrim(osh_key)) between 1 and 10 and osh_key = btrim(osh_key)),
  catalog_name text not null
    check (length(btrim(catalog_name)) > 0),
  -- sha256 of the canonical catalog entry {oshType, key, name} as read from zvoove.
  catalog_entry_sha256 text not null
    check (catalog_entry_sha256 ~ '^[0-9a-f]{64}$'),
  -- Who did it (name supplied by the operator) and, for an approval, what was stated.
  actor text not null
    check (length(btrim(actor)) between 1 and 80),
  -- approved -> the proposal; revoked -> the approval being withdrawn (null only for a
  -- mapping row that predates the approval requirement).
  proposal_id uuid references public.belehrung_osh_mapping_events (id) on delete restrict,
  statement text,
  reason text,
  created_at timestamptz not null default now(),
  constraint belehrung_osh_mapping_events_proposed_shape
    check (event_type <> 'proposed' or (proposal_id is null and statement is null and reason is null)),
  constraint belehrung_osh_mapping_events_approved_shape
    check (event_type <> 'approved' or (proposal_id is not null and statement is not null and reason is null)),
  constraint belehrung_osh_mapping_events_revoked_shape
    check (event_type <> 'revoked' or length(btrim(coalesce(reason, ''))) > 0)
);

-- One approval per proposal: approving twice cannot create two approval events.
create unique index belehrung_osh_mapping_events_one_approval
  on public.belehrung_osh_mapping_events (proposal_id)
  where event_type = 'approved';
create index idx_belehrung_osh_mapping_events_training
  on public.belehrung_osh_mapping_events (training, created_at desc);

create function public.guard_belehrung_osh_mapping_event_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a Belehrung OSH mapping audit event is immutable' using errcode = 'P0006';
end;
$$;

revoke all on function public.guard_belehrung_osh_mapping_event_immutable() from public, anon, authenticated, service_role;

create trigger guard_belehrung_osh_mapping_event_no_change
  before update or delete on public.belehrung_osh_mapping_events
  for each row execute function public.guard_belehrung_osh_mapping_event_immutable();
create trigger guard_belehrung_osh_mapping_event_no_truncate
  before truncate on public.belehrung_osh_mapping_events
  for each statement execute function public.guard_belehrung_osh_mapping_event_immutable();

alter table public.belehrung_osh_mapping_events enable row level security;
revoke all on table public.belehrung_osh_mapping_events from public, anon, authenticated, service_role;
grant select on public.belehrung_osh_mapping_events to service_role;

-- ---------------------------------------------------------------------
-- 2) A mapping row must carry its approval
-- ---------------------------------------------------------------------
alter table public.belehrung_osh_mappings
  add column approval_event_id uuid
    references public.belehrung_osh_mapping_events (id) on delete restrict;
-- NOT VALID: rows that may exist from before are left alone (the export refuses
-- them, see getValidatedOshMapping), every new or changed row must be approved.
alter table public.belehrung_osh_mappings
  add constraint belehrung_osh_mappings_approved check (approval_event_id is not null) not valid;

-- The single-step, free-text path is gone.
drop function public.internal_belehrung_osh_mapping_validate(text, text, text, text, text);

-- ---------------------------------------------------------------------
-- 3) propose
-- ---------------------------------------------------------------------
create function public.belehrung_osh_mapping_propose(
  p_training text,
  p_osh_type text,
  p_osh_key text,
  p_catalog_name text,
  p_catalog_entry_sha256 text,
  p_actor text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_training is null or p_training not in ('sicherheit', 'folgebelehrung')
     or p_osh_type is null or p_osh_type not in ('safety', 'health')
     or p_osh_key is null or length(btrim(p_osh_key)) not between 1 and 10 or p_osh_key <> btrim(p_osh_key)
     or p_catalog_name is null or length(btrim(p_catalog_name)) = 0
     or p_catalog_entry_sha256 is null or p_catalog_entry_sha256 !~ '^[0-9a-f]{64}$'
     or p_actor is null or length(btrim(p_actor)) not between 1 and 80 then
    raise exception 'invalid OSH mapping proposal' using errcode = 'P0004';
  end if;

  insert into public.belehrung_osh_mapping_events
    (event_type, training, osh_type, osh_key, catalog_name, catalog_entry_sha256, actor)
  values ('proposed', p_training, p_osh_type, p_osh_key, p_catalog_name, p_catalog_entry_sha256, btrim(p_actor))
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.belehrung_osh_mapping_propose(text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.belehrung_osh_mapping_propose(text, text, text, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 4) approve: explicit statement, catalog re-checked, never a silent replacement
-- ---------------------------------------------------------------------
-- Errors: P0004 invalid input, P0002 unknown proposal, P0008 the proposal is not
-- the newest one of its training (superseded), P0007 the catalog entry changed
-- since the proposal, P0011 the statement is not the exact required sentence,
-- P0009 another mapping is active for the training (revoke it first).
create function public.belehrung_osh_mapping_approve(
  p_proposal_id uuid,
  p_approver text,
  p_statement text,
  p_catalog_name text,
  p_catalog_entry_sha256 text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  pr public.belehrung_osh_mapping_events;
  v_existing public.belehrung_osh_mappings;
  v_event uuid;
  v_expected text;
  v_has_mapping boolean;
begin
  if p_proposal_id is null
     or p_approver is null or length(btrim(p_approver)) not between 1 and 80
     or p_statement is null or p_catalog_name is null
     or p_catalog_entry_sha256 is null or p_catalog_entry_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid OSH mapping approval' using errcode = 'P0004';
  end if;

  select * into pr from public.belehrung_osh_mapping_events e
  where e.id = p_proposal_id and e.event_type = 'proposed';
  if not found then
    raise exception 'unknown OSH mapping proposal' using errcode = 'P0002';
  end if;

  perform pg_advisory_xact_lock(hashtext('belehrung_osh_mapping:' || pr.training));

  -- Approving the same proposal again is a no-op that reports the first approval.
  select e.id into v_event from public.belehrung_osh_mapping_events e
  where e.event_type = 'approved' and e.proposal_id = pr.id;
  if found then
    return jsonb_build_object('outcome', 'already_approved', 'event_id', v_event);
  end if;

  -- Only the newest proposal of a training can be approved.
  if exists (
    select 1 from public.belehrung_osh_mapping_events e
    where e.training = pr.training and e.event_type = 'proposed'
      and (e.created_at, e.id) > (pr.created_at, pr.id)
  ) then
    raise exception 'this OSH mapping proposal was superseded by a newer one' using errcode = 'P0008';
  end if;

  if p_catalog_name <> pr.catalog_name or p_catalog_entry_sha256 <> pr.catalog_entry_sha256 then
    raise exception 'the zvoove catalog entry changed since the proposal' using errcode = 'P0007';
  end if;

  v_expected := 'Ich genehmige die Zuordnung ' || pr.training || ' -> ' || pr.osh_type || ' ' || pr.osh_key
                || ' (' || pr.catalog_name || ')';
  if p_statement <> v_expected then
    raise exception 'the approval statement does not match the proposal' using errcode = 'P0011';
  end if;

  select * into v_existing from public.belehrung_osh_mappings m where m.training = pr.training;
  v_has_mapping := found;
  if v_has_mapping and (v_existing.osh_type <> pr.osh_type or v_existing.osh_key <> pr.osh_key) then
    raise exception 'another OSH mapping is active for this training: revoke it first' using errcode = 'P0009';
  end if;

  insert into public.belehrung_osh_mapping_events
    (event_type, training, osh_type, osh_key, catalog_name, catalog_entry_sha256, actor, proposal_id, statement)
  values ('approved', pr.training, pr.osh_type, pr.osh_key, pr.catalog_name, pr.catalog_entry_sha256,
          btrim(p_approver), pr.id, p_statement)
  returning id into v_event;

  if not v_has_mapping then
    insert into public.belehrung_osh_mappings
      (training, osh_type, osh_key, catalog_name, validated_at, validated_by, approval_event_id)
    values (pr.training, pr.osh_type, pr.osh_key, pr.catalog_name, now(), btrim(p_approver), v_event);
  else
    -- The same entry is already mapped (e.g. a row from before approvals were recorded): attach this approval.
    update public.belehrung_osh_mappings m
    set approval_event_id = v_event, validated_at = now(), validated_by = btrim(p_approver)
    where m.training = pr.training;
  end if;

  return jsonb_build_object('outcome', 'approved', 'event_id', v_event);
end;
$$;

revoke all on function public.belehrung_osh_mapping_approve(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.belehrung_osh_mapping_approve(uuid, text, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 5) revoke: stops the export for a training at once; the history stays
-- ---------------------------------------------------------------------
create function public.belehrung_osh_mapping_revoke(
  p_training text,
  p_actor text,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  m public.belehrung_osh_mappings;
  a public.belehrung_osh_mapping_events;
begin
  if p_training is null or p_training not in ('sicherheit', 'folgebelehrung')
     or p_actor is null or length(btrim(p_actor)) not between 1 and 80
     or p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'invalid OSH mapping revocation' using errcode = 'P0004';
  end if;

  perform pg_advisory_xact_lock(hashtext('belehrung_osh_mapping:' || p_training));

  select * into m from public.belehrung_osh_mappings x where x.training = p_training;
  if not found then
    return false;
  end if;

  select * into a from public.belehrung_osh_mapping_events e where e.id = m.approval_event_id;

  insert into public.belehrung_osh_mapping_events
    (event_type, training, osh_type, osh_key, catalog_name, catalog_entry_sha256, actor, proposal_id, reason)
  values ('revoked', m.training, m.osh_type, m.osh_key, m.catalog_name,
          coalesce(a.catalog_entry_sha256, repeat('0', 64)), btrim(p_actor),
          a.id, btrim(p_reason));

  delete from public.belehrung_osh_mappings x where x.training = p_training;
  return true;
end;
$$;

revoke all on function public.belehrung_osh_mapping_revoke(text, text, text) from public, anon, authenticated;
grant execute on function public.belehrung_osh_mapping_revoke(text, text, text) to service_role;
