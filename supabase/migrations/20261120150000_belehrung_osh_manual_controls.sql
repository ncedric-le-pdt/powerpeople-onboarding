-- Package 3 / PR C: manual and batch controls for the zvoove OSH export, a persistent identity-block reason,
-- and an insert-only audit of every manual operation.
--
-- Additive and compatible with the deployed application: nothing existing is redefined. The automatic job
-- keeps using the same claim/finalize/fail/sweep functions, so manual and automatic processing share one
-- ledger and one set of state transitions.
--
-- 1) belehrung_osh_exports.block_reason / blocked_at: WHY a pending (or failed) row is not being written,
--    when the reason is that the applicant's zvoove identity could not be verified. Closed vocabulary, no
--    personal data. It never changes the status: a blocked row is still 'pending' and is simply not written
--    until the identity verifies; the job clears the reason as soon as it does.
-- 2) belehrung_osh_manual_events: one immutable row per record per manual operation (who, which batch,
--    what was asked, what happened). Written only by a SECURITY DEFINER function.
-- 3) office_authorize_belehrung_osh_exports / office_list_belehrung_osh_exports: the branch authorization of
--    the Office controls. A row is visible to a branch only through the applicant's confirmed export in THAT
--    branch (the same rule every Belehrungen Office view uses); another branch's id is simply not returned.

-- ---------------------------------------------------------------------
-- 1) Persistent identity-block reason
-- ---------------------------------------------------------------------
alter table public.belehrung_osh_exports
  add column block_reason text,
  add column blocked_at timestamptz,
  add constraint belehrung_osh_exports_block_reason_check
    check (block_reason is null or block_reason in (
      'identity_mismatch', 'identity_unverified', 'identity_name_match_unconfirmed', 'identity_unresolvable'
    )),
  add constraint belehrung_osh_exports_block_pair
    check ((block_reason is null) = (blocked_at is null));

create function public.internal_belehrung_osh_note_block(p_export_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_reason is null or p_reason not in (
    'identity_mismatch', 'identity_unverified', 'identity_name_match_unconfirmed', 'identity_unresolvable'
  ) then
    raise exception 'invalid OSH block reason' using errcode = 'P0004';
  end if;
  -- Only waiting rows; never a claimed, exported or reconciliation row. The timestamp keeps the FIRST time
  -- the current reason was seen (a repeated identical note changes nothing).
  update public.belehrung_osh_exports e
     set block_reason = p_reason,
         blocked_at = case when e.block_reason is distinct from p_reason then now() else e.blocked_at end
   where e.id = p_export_id
     and e.status in ('pending', 'failed')
     and (e.block_reason is distinct from p_reason);
end;
$$;

create function public.internal_belehrung_osh_clear_block(p_export_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.belehrung_osh_exports e
     set block_reason = null, blocked_at = null
   where e.id = p_export_id and e.block_reason is not null;
$$;

-- ---------------------------------------------------------------------
-- 2) Audit of manual operations
-- ---------------------------------------------------------------------
create table public.belehrung_osh_manual_events (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null,
  export_id uuid not null references public.belehrung_osh_exports (id) on delete restrict,
  applicant_id uuid not null references public.applicants (id) on delete restrict,
  branch public.branch_enum not null,
  -- The Office user's auth id, taken from the verified session by the server (never from the browser).
  actor_office_user_id uuid not null,
  action text not null check (action in ('export', 'reconcile')),
  outcome text not null check (outcome in (
    'exported', 'adopted', 'failed', 'reconciliation_required', 'reconciled', 'unchanged',
    'deferred_candidate', 'blocked_identity', 'skipped_no_mapping', 'skipped_other',
    'not_eligible', 'not_found', 'claimed_elsewhere', 'gate_closed'
  )),
  created_at timestamptz not null default now()
);

create index idx_belehrung_osh_manual_events_export on public.belehrung_osh_manual_events (export_id, created_at desc);
create index idx_belehrung_osh_manual_events_batch on public.belehrung_osh_manual_events (batch_id);

create function public.guard_belehrung_osh_manual_event_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a Belehrung OSH manual audit event is immutable' using errcode = 'P0006';
end;
$$;
revoke all on function public.guard_belehrung_osh_manual_event_immutable() from public, anon, authenticated, service_role;

create trigger guard_belehrung_osh_manual_event_no_change
  before update or delete on public.belehrung_osh_manual_events
  for each row execute function public.guard_belehrung_osh_manual_event_immutable();
create trigger guard_belehrung_osh_manual_event_no_truncate
  before truncate on public.belehrung_osh_manual_events
  for each statement execute function public.guard_belehrung_osh_manual_event_immutable();

alter table public.belehrung_osh_manual_events enable row level security;
revoke all on table public.belehrung_osh_manual_events from public, anon, authenticated, service_role;
grant select on public.belehrung_osh_manual_events to service_role;

create function public.internal_belehrung_osh_record_manual_event(
  p_batch_id uuid,
  p_export_id uuid,
  p_branch public.branch_enum,
  p_actor_office_user_id uuid,
  p_action text,
  p_outcome text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant uuid;
begin
  if p_batch_id is null or p_export_id is null or p_branch is null or p_actor_office_user_id is null then
    raise exception 'invalid OSH manual event input' using errcode = 'P0004';
  end if;
  select e.applicant_id into v_applicant from public.belehrung_osh_exports e where e.id = p_export_id;
  if v_applicant is null then
    raise exception 'OSH export not found' using errcode = 'P0002';
  end if;
  -- Defence in depth: the event is recorded only for a record the given branch is entitled to see.
  if not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_branch) c where c.applicant_id = v_applicant
  ) then
    raise exception 'OSH export not found' using errcode = 'P0002';
  end if;
  insert into public.belehrung_osh_manual_events (batch_id, export_id, applicant_id, branch, actor_office_user_id, action, outcome)
  values (p_batch_id, p_export_id, v_applicant, p_branch, p_actor_office_user_id, p_action, p_outcome);
end;
$$;

-- ---------------------------------------------------------------------
-- 3) Branch-scoped Office reads
-- ---------------------------------------------------------------------
-- Which of the given ledger rows the branch may act on. Rows of other branches (and unknown ids) are simply
-- absent from the answer: the caller cannot tell the difference.
create function public.office_authorize_belehrung_osh_exports(
  p_office_branch public.branch_enum,
  p_export_ids uuid[]
)
returns table (export_id uuid, applicant_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null or p_export_ids is null then
    raise exception 'office branch and export ids are required' using errcode = 'P0004';
  end if;
  if cardinality(p_export_ids) > 100 then
    raise exception 'too many export ids' using errcode = 'P0004';
  end if;
  return query
  select e.id, e.applicant_id
    from public.belehrung_osh_exports e
    join public.internal_belehrung_confirmed_exports(p_office_branch) c on c.applicant_id = e.applicant_id
   where e.id = any (p_export_ids);
end;
$$;

-- The branch's OSH records that still need attention (everything not yet exported), with the employee's name
-- and Personalnummer as every Belehrungen view shows them.
create function public.office_list_belehrung_osh_exports(p_office_branch public.branch_enum)
returns table (
  export_id uuid,
  applicant_id uuid,
  first_name text,
  last_name text,
  personalnummer text,
  training text,
  status text,
  valid_from date,
  valid_to date,
  attempts integer,
  last_error_code text,
  block_reason text,
  zvoove_resource_type text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;
  return query
  select e.id, e.applicant_id, p.first_name, p.last_name, c.personalnummer, e.training, e.status,
         e.valid_from, e.valid_to, e.attempts, e.last_error_code, e.block_reason, l.resource_type
    from public.belehrung_osh_exports e
    join public.internal_belehrung_confirmed_exports(p_office_branch) c on c.applicant_id = e.applicant_id
    join public.applicant_profiles p on p.applicant_id = e.applicant_id
    left join public.zvoove_links l on l.applicant_id = e.applicant_id
   where e.status <> 'exported'
   order by e.created_at asc
   limit 200;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'internal_belehrung_osh_note_block(uuid, text)',
    'internal_belehrung_osh_clear_block(uuid)',
    'internal_belehrung_osh_record_manual_event(uuid, uuid, public.branch_enum, uuid, text, text)',
    'office_authorize_belehrung_osh_exports(public.branch_enum, uuid[])',
    'office_list_belehrung_osh_exports(public.branch_enum)'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('revoke all on function public.%s from anon', f);
    execute format('revoke all on function public.%s from authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
