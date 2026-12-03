-- Belehrungen: manual resolution of transfer errors ("Erledigt" in Office > Belehrungen > Übertragungsfehler).
--
-- A transfer error (OSH date record or Belehrungsnachweis PE document) that was handled outside PowerPeople, or
-- that no longer needs action, can be closed by an Administrator with a mandatory reason.
--
--   * New terminal ledger status 'manually_resolved' on belehrung_osh_exports and belehrung_completion_exports.
--     It is NOT 'exported': no zvoove id, no exported_at, never counted as transferred. Every claim / list-due /
--     finalize / settle / sweep / retry function matches explicit statuses (pending, failed, in_flight,
--     reconciliation_required, blocked_identity) and none matches 'manually_resolved', so automatic and manual
--     retries and stale-claim recovery cannot touch it. The original error code, attempts, block reason and
--     claim history stay on the row.
--   * belehrung_transfer_resolutions: insert-only audit (who, when, why, previous state). One row per ledger
--     row at most.
--   * internal_belehrung_transfer_errors: ONE definition of "an active transfer error" for both ledgers; the
--     Übertragungsfehler list and counter (Office and Lohn) read it, so resolved rows leave both.
--   * office_resolve_belehrung_transfer_error: Administrator only (internal_office_actor_is_admin), branch of the
--     record compared with the branch the server selected, row locked FOR UPDATE. Refuses in-flight, exported,
--     already resolved and ordinary pending rows (listed or not). Resolving a transfer does not touch the applicant's
--     operational outcome or any other record.
--
-- No data is changed by this migration. Additive; the two status check constraints are widened.

-- ---------------------------------------------------------------------
-- 1) New terminal status
-- ---------------------------------------------------------------------
alter table public.belehrung_osh_exports drop constraint belehrung_osh_exports_status_check;
alter table public.belehrung_osh_exports
  add constraint belehrung_osh_exports_status_check
  check (status in ('pending', 'in_flight', 'exported', 'failed', 'reconciliation_required', 'manually_resolved'));

alter table public.belehrung_completion_exports drop constraint belehrung_completion_exports_status_check;
alter table public.belehrung_completion_exports
  add constraint belehrung_completion_exports_status_check
  check (status in ('pending', 'in_flight', 'exported', 'blocked_employee', 'blocked_identity',
                    'failed', 'reconciliation_required', 'manually_resolved'));

-- A resolved row keeps its block reason (original error information): the pairing rule gets one more state.
alter table public.belehrung_completion_exports drop constraint belehrung_completion_exports_block_reason_consistency;
alter table public.belehrung_completion_exports
  add constraint belehrung_completion_exports_block_reason_consistency check (
    status = 'manually_resolved'
    or (status in ('blocked_employee', 'blocked_identity')) = (block_reason is not null)
  );

-- ---------------------------------------------------------------------
-- 2) Audit
-- ---------------------------------------------------------------------
create table public.belehrung_transfer_resolutions (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('osh', 'completion')),
  osh_export_id uuid references public.belehrung_osh_exports (id) on delete restrict,
  completion_export_id uuid references public.belehrung_completion_exports (id) on delete restrict,
  applicant_id uuid not null references public.applicants (id) on delete restrict,
  branch public.branch_enum not null,
  previous_status text not null,
  previous_problem_reason text not null,
  previous_error_code text,
  previous_block_reason text,
  previous_attempts integer not null,
  reason text not null check (length(btrim(reason, E' \t\r\n')) between 1 and 500),
  -- The Administrator's account id, kept as a plain value (no foreign key): the audit is immutable, so a
  -- cascading ON DELETE SET NULL from a removed account would be refused (same choice as belehrung_osh_manual_events).
  resolved_by uuid not null,
  resolved_at timestamptz not null default now(),
  constraint belehrung_transfer_resolutions_one_target check (
    (kind = 'osh' and osh_export_id is not null and completion_export_id is null)
    or (kind = 'completion' and completion_export_id is not null and osh_export_id is null)
  )
);

create unique index belehrung_transfer_resolutions_osh_key
  on public.belehrung_transfer_resolutions (osh_export_id) where osh_export_id is not null;
create unique index belehrung_transfer_resolutions_completion_key
  on public.belehrung_transfer_resolutions (completion_export_id) where completion_export_id is not null;
create index idx_belehrung_transfer_resolutions_applicant
  on public.belehrung_transfer_resolutions (applicant_id, resolved_at desc);

create function public.guard_belehrung_transfer_resolution_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a Belehrung transfer resolution is immutable' using errcode = 'P0006';
end;
$$;
revoke all on function public.guard_belehrung_transfer_resolution_immutable() from public, anon, authenticated, service_role;

create trigger guard_belehrung_transfer_resolution_no_change
  before update or delete on public.belehrung_transfer_resolutions
  for each row execute function public.guard_belehrung_transfer_resolution_immutable();
create trigger guard_belehrung_transfer_resolution_no_truncate
  before truncate on public.belehrung_transfer_resolutions
  for each statement execute function public.guard_belehrung_transfer_resolution_immutable();

alter table public.belehrung_transfer_resolutions enable row level security;
revoke all on table public.belehrung_transfer_resolutions from public, anon, authenticated, service_role;
grant select on public.belehrung_transfer_resolutions to service_role;

-- ---------------------------------------------------------------------
-- 3) One definition of an active transfer error
-- ---------------------------------------------------------------------
-- OSH: the existing monitor's problem rows (statuses pending / failed / reconciliation_required only; an
-- in-flight, exported or resolved row never has a problem reason). PE completion document: failed, blocked and
-- reconciliation_required rows. A row is resolvable exactly when it is listed here.
create function public.internal_belehrung_transfer_errors(p_branch public.branch_enum)
returns table (
  kind text,
  export_id uuid,
  applicant_id uuid,
  personalnummer text,
  first_name text,
  last_name text,
  training text,
  status text,
  problem_reason text,
  last_error_code text,
  attempts integer,
  identity_mismatch boolean,
  block_reason text,
  completed_at timestamptz,
  valid_from date,
  valid_to date
)
language sql
stable
security definer
set search_path = ''
as $$
  select 'osh'::text, m.export_id, m.applicant_id, m.personalnummer, m.first_name, m.last_name, m.training,
         m.status, m.problem_reason, m.last_error_code, m.attempts, m.identity_mismatch, m.block_reason,
         m.completed_at, m.valid_from, m.valid_to
    from public.internal_belehrung_osh_monitor(p_branch) m
   where m.problem_reason is not null
  union all
  select 'completion'::text, c.id, c.applicant_id, b.personalnummer, b.first_name, b.last_name, null::text,
         c.status,
         case c.status
           when 'reconciliation_required' then 'reconciliation_required'
           when 'failed' then 'export_failed'
           else 'blocked'
         end,
         c.last_error_code, c.attempts, false, c.block_reason, sub.submitted_at, null::date, null::date
    from public.belehrung_completion_exports c
    join public.internal_belehrung_dashboard_base(p_branch) b on b.applicant_id = c.applicant_id
    join public.belehrung_submissions sub on sub.id = c.submission_id
   where c.status in ('failed', 'blocked_identity', 'blocked_employee', 'reconciliation_required');
$$;

revoke all on function public.internal_belehrung_transfer_errors(public.branch_enum)
  from public, anon, authenticated, service_role;

-- Summary counter and list (Office and Lohn share these) now read the unified source; the list gains "kind".
create or replace function public.internal_belehrung_dashboard_summary(p_branch public.branch_enum)
returns table (
  count_exportiert bigint,
  count_geschickt bigint,
  count_noch_offen bigint,
  count_abgegeben bigint,
  count_einladungen bigint,
  count_wartet_auf_mitarbeiter bigint,
  count_osh_fehler bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.awaiting_first_invitation),
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.cycle_status = 'invited'),
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.cycle_status = 'in_progress'),
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.cycle_status = 'submitted'),
    (select count(*)
       from public.belehrung_invitations i
       join public.belehrung_cycles c on c.id = i.cycle_id
       join public.internal_belehrung_dashboard_base(p_branch) b on b.applicant_id = c.applicant_id),
    (select count(distinct o.applicant_id)
       from public.internal_belehrung_osh_monitor(p_branch) o
      where o.waiting_reason is not null and o.cycle_status = 'submitted'),
    (select count(*) from public.internal_belehrung_transfer_errors(p_branch));
$$;

create or replace function public.internal_belehrung_dashboard_list(
  p_branch public.branch_enum,
  p_view text,
  p_page integer,
  p_page_size integer
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_offset integer;
begin
  if p_branch is null then
    raise exception 'branch is required' using errcode = 'P0004';
  end if;

  if p_view is null or p_view not in (
    'exportiert', 'geschickt', 'noch_offen', 'abgegeben',
    'einladungen', 'wartet_auf_mitarbeiter', 'osh_fehler'
  ) then
    raise exception 'invalid view' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  if p_view in ('exportiert', 'geschickt', 'noch_offen', 'abgegeben') then
    return query
    with filtered as (
      select b.*
      from public.internal_belehrung_dashboard_base(p_branch) b
      where (p_view = 'exportiert' and b.awaiting_first_invitation)
         or (p_view = 'geschickt' and b.cycle_status = 'invited')
         or (p_view = 'noch_offen' and b.cycle_status = 'in_progress')
         or (p_view = 'abgegeben' and b.cycle_status = 'submitted')
    ),
    paged as (
      select f.* from filtered f
      order by f.exported_at desc, f.applicant_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'exported_at', pg.exported_at,
          'is_historical', public.internal_belehrung_is_historical(pg.exported_at),
          'cycle_status', pg.cycle_status,
          'invited_at', pg.invited_at,
          'folgebelehrung_completed_at', pg.folgebelehrung_completed_at,
          'sicherheitsbelehrung_completed_at', pg.sicherheitsbelehrung_completed_at,
          'submitted_at', pg.submitted_at,
          'next_renewal_due_on', pg.next_renewal_due_on
        ) order by pg.exported_at desc, pg.applicant_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);

  elsif p_view = 'einladungen' then
    return query
    with filtered as (
      select
        i.id as invitation_id,
        c.applicant_id,
        b.personalnummer,
        b.first_name,
        b.last_name,
        i.trigger,
        i.status as invitation_status,
        i.attempted_at,
        i.sent_at,
        i.revoked_at,
        i.error_code as invitation_error_code,
        c.cycle_number,
        ls.kind as send_kind,
        ls.status as send_status,
        ls.error_code as send_error_code,
        ls.resolved_at as send_resolved_at
      from public.belehrung_invitations i
      join public.belehrung_cycles c on c.id = i.cycle_id
      join public.internal_belehrung_dashboard_base(p_branch) b on b.applicant_id = c.applicant_id
      left join lateral (
        select s.kind, s.status, s.error_code, s.resolved_at
        from public.belehrung_invitation_sends s
        where s.invitation_id = i.id
        order by s.created_at desc, s.id desc
        limit 1
      ) ls on true
    ),
    paged as (
      select f.* from filtered f
      order by f.attempted_at desc, f.invitation_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'invitation_id', pg.invitation_id,
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'origin', pg.trigger,
          'invitation_state', pg.invitation_status,
          'attempted_at', pg.attempted_at,
          'sent_at', pg.sent_at,
          'revoked_at', pg.revoked_at,
          'cycle_number', pg.cycle_number,
          'send_kind', pg.send_kind,
          'send_status', pg.send_status,
          'send_resolved', pg.send_resolved_at is not null,
          'error_code', coalesce(pg.send_error_code, pg.invitation_error_code)
        ) order by pg.attempted_at desc, pg.invitation_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);

  elsif p_view = 'wartet_auf_mitarbeiter' then
    return query
    with filtered as (
      select
        o.applicant_id,
        min(o.personalnummer) as personalnummer,
        min(o.first_name) as first_name,
        min(o.last_name) as last_name,
        max(o.completed_at) as completed_at,
        min(o.waiting_reason) as reason,
        jsonb_agg(
          jsonb_build_object(
            'training', o.training,
            'status', o.status,
            'valid_from', o.valid_from,
            'valid_to', o.valid_to
          ) order by o.training
        ) as trainings
      from public.internal_belehrung_osh_monitor(p_branch) o
      where o.waiting_reason is not null and o.cycle_status = 'submitted'
      group by o.applicant_id
    ),
    paged as (
      select f.* from filtered f
      order by f.completed_at desc, f.applicant_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'completed_at', pg.completed_at,
          'reason', pg.reason,
          'trainings', pg.trainings
        ) order by pg.completed_at desc, pg.applicant_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);

  else
    return query
    with filtered as (
      select o.*
      from public.internal_belehrung_transfer_errors(p_branch) o
    ),
    paged as (
      select f.* from filtered f
      order by f.completed_at desc, f.applicant_id, f.kind, f.training nulls last, f.export_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'kind', pg.kind,
          'export_id', pg.export_id,
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'training', pg.training,
          'status', pg.status,
          'reason', pg.problem_reason,
          'error_code', pg.last_error_code,
          'attempts', pg.attempts,
          'identity_mismatch', pg.identity_mismatch,
          'block_reason', pg.block_reason,
          'completed_at', pg.completed_at,
          'valid_from', pg.valid_from,
          'valid_to', pg.valid_to
        ) order by pg.completed_at desc, pg.applicant_id, pg.kind, pg.training nulls last, pg.export_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);
  end if;
end;
$$;

-- The manual OSH controls list "records that still need attention": a resolved record needs none.
create or replace function public.office_list_belehrung_osh_exports(p_office_branch public.branch_enum)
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
   where e.status not in ('exported', 'manually_resolved')
   order by e.created_at asc
   limit 200;
end;
$$;

-- ---------------------------------------------------------------------
-- 4) Resolution (Administrator only)
-- ---------------------------------------------------------------------
-- Outcomes: resolved | not_resolvable (not a genuine error: ordinary pending, exported, in flight, already
-- resolved, or no longer listed). Raises 42501 (not an Administrator), P0004 (input), P0002 (unknown record,
-- other branch, or an actor that may not act in that branch: one answer, no existence oracle).
create function public.office_resolve_belehrung_transfer_error(
  p_kind text,
  p_export_id uuid,
  p_reason text,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reason text := nullif(btrim(p_reason, E' \t\r\n'), '');
  v_applicant uuid;
  v_status text;
  v_error text;
  v_block text;
  v_attempts integer;
  v_problem text;
begin
  if p_kind is null or p_kind not in ('osh', 'completion') or p_export_id is null
     or p_office_user_id is null or p_office_branch is null then
    raise exception 'kind, record, office user and branch are required' using errcode = 'P0004';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  if length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  if not public.internal_office_actor_is_admin(p_office_user_id) then
    raise exception 'administrator role required' using errcode = '42501';
  end if;
  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'record not found' using errcode = 'P0002';
  end if;

  if p_kind = 'osh' then
    select e.applicant_id into v_applicant from public.belehrung_osh_exports e where e.id = p_export_id;
  else
    select e.applicant_id into v_applicant from public.belehrung_completion_exports e where e.id = p_export_id;
  end if;
  if v_applicant is null
     or not exists (select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) c
                    where c.applicant_id = v_applicant) then
    raise exception 'record not found' using errcode = 'P0002';
  end if;

  -- Lock the ledger row. A worker claim is an UPDATE of the same row: it either committed first (the row is
  -- in_flight and refused below) or waits for this transaction and then no longer matches (status is
  -- manually_resolved).
  if p_kind = 'osh' then
    select e.status, e.last_error_code, e.block_reason, e.attempts
      into v_status, v_error, v_block, v_attempts
      from public.belehrung_osh_exports e where e.id = p_export_id for update;
  else
    select e.status, e.last_error_code, e.block_reason, e.attempts
      into v_status, v_error, v_block, v_attempts
      from public.belehrung_completion_exports e where e.id = p_export_id for update;
  end if;

  if v_status is null then
    raise exception 'record not found' using errcode = 'P0002';
  end if;

  select t.problem_reason into v_problem
    from public.internal_belehrung_transfer_errors(p_office_branch) t
   where t.kind = p_kind and t.export_id = p_export_id;

  -- Resolvable: a genuine failure (failed, reconciliation_required, a blocked completion document) or a pending
  -- record that is blocked (it carries a block reason). An ordinary pending record, even one listed because it
  -- waits for a mapping or an employee, is still processing normally and is never resolvable.
  if v_problem is null
     or not (v_status in ('failed', 'reconciliation_required', 'blocked_identity', 'blocked_employee')
             or (v_status = 'pending' and v_block is not null)) then
    outcome := 'not_resolvable';
    return next;
    return;
  end if;

  if p_kind = 'osh' then
    update public.belehrung_osh_exports e set status = 'manually_resolved' where e.id = p_export_id;
    insert into public.belehrung_transfer_resolutions (
      kind, osh_export_id, applicant_id, branch, previous_status, previous_problem_reason, previous_error_code,
      previous_block_reason, previous_attempts, reason, resolved_by)
    values ('osh', p_export_id, v_applicant, p_office_branch, v_status, v_problem, v_error, v_block, v_attempts,
            v_reason, p_office_user_id);
  else
    update public.belehrung_completion_exports e set status = 'manually_resolved' where e.id = p_export_id;
    insert into public.belehrung_transfer_resolutions (
      kind, completion_export_id, applicant_id, branch, previous_status, previous_problem_reason, previous_error_code,
      previous_block_reason, previous_attempts, reason, resolved_by)
    values ('completion', p_export_id, v_applicant, p_office_branch, v_status, v_problem, v_error, v_block,
            v_attempts, v_reason, p_office_user_id);
  end if;

  outcome := 'resolved';
  return next;
end;
$$;

-- Read side for the Belehrungen employee page: resolutions of one applicant, branch checked like every other
-- Belehrungen read (same P0002 for unknown / other branch / no confirmed export).
create function public.office_list_belehrung_transfer_resolutions(
  p_applicant_id uuid,
  p_office_branch public.branch_enum
)
returns table (
  kind text,
  training text,
  previous_status text,
  previous_error_code text,
  reason text,
  resolved_at timestamptz,
  resolved_by uuid
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_applicant_id is null or p_office_branch is null then
    raise exception 'applicant and branch are required' using errcode = 'P0004';
  end if;
  if not exists (select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) c
                 where c.applicant_id = p_applicant_id) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;
  return query
  select r.kind, o.training, r.previous_status, r.previous_error_code, r.reason, r.resolved_at, r.resolved_by
    from public.belehrung_transfer_resolutions r
    left join public.belehrung_osh_exports o on o.id = r.osh_export_id
   where r.applicant_id = p_applicant_id
   order by r.resolved_at desc, r.id;
end;
$$;

-- ---------------------------------------------------------------------
-- 5) Privileges (explicit; SEC-01)
-- ---------------------------------------------------------------------
revoke all on function public.office_resolve_belehrung_transfer_error(text, uuid, text, uuid, public.branch_enum)
  from public, anon, authenticated;
grant execute on function public.office_resolve_belehrung_transfer_error(text, uuid, text, uuid, public.branch_enum)
  to service_role;
revoke all on function public.office_list_belehrung_transfer_resolutions(uuid, public.branch_enum)
  from public, anon, authenticated;
grant execute on function public.office_list_belehrung_transfer_resolutions(uuid, public.branch_enum)
  to service_role;

do $$
declare
  f regprocedure;
begin
  foreach f in array array[
    'public.office_resolve_belehrung_transfer_error(text,uuid,text,uuid,public.branch_enum)'::regprocedure,
    'public.office_list_belehrung_transfer_resolutions(uuid,public.branch_enum)'::regprocedure]
  loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute') then
      raise exception 'a browser role can execute %', f;
    end if;
    if not has_function_privilege('service_role', f, 'execute') then
      raise exception 'service_role cannot execute %', f;
    end if;
  end loop;
  if has_function_privilege('service_role', 'public.internal_belehrung_transfer_errors(public.branch_enum)'::regprocedure, 'execute') then
    raise exception 'internal_belehrung_transfer_errors must not be callable by service_role';
  end if;
end $$;
