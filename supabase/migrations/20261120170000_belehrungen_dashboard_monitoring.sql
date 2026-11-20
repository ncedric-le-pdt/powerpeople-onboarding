-- Belehrungen dashboard & monitoring (Package 2).
--
-- 1) Exportiert now means "awaiting the first provider-accepted invitation".
--    An applicant leaves Exportiert (list AND count) as soon as the current Belehrung cycle is no longer
--    'pending', i.e. as soon as an invitation was accepted by the email provider (or confirmed delivered by
--    Office after an 'unknown' send): office_finalize_belehrung_send / office_resolve_belehrung_unknown_send
--    move the cycle to 'invited' in that moment, and a corrected email address moves it back to 'pending'
--    (that applicant is then awaiting a fresh invitation again). A failed, unknown or in-flight attempt never
--    changes the cycle, so those applicants stay in Exportiert and stay actionable. The applicant's export
--    status in the main applicant tables is not touched: only the Belehrungen dashboard changes.
--    Geschickt / Noch offen / Abgegeben are unchanged.
--
-- 2) Three read-only monitoring views, available to Office and (new) Lohn:
--      einladungen             one row per invitation (history, newest first)
--      wartet_auf_mitarbeiter  applicants with a submitted cycle, pending OSH records and no zvoove employee yet
--      osh_fehler              OSH export records that failed, need reconciliation, or are blocked by a
--                              missing / unapproved mapping or a missing zvoove identity link
--
-- 3) The list and summary logic lives ONCE in internal_* functions (no role may execute them). The Office
--    RPCs keep their names and branch-scoping contract (caller-supplied branch, service_role only); the new
--    Lohn RPCs resolve the branch from lohn_users inside the database (internal_lohn_user_branch), cannot be
--    given a branch and fail closed (42501) for an id that is not a Lohn user. Nothing here writes.
--
-- No email address, token, provider message id or free text is ever returned: error information is the
-- closed error codes the existing workflows already store.

-- ---------------------------------------------------------------------
-- 1) Shared base: one row per confirmed-export applicant of the branch
-- ---------------------------------------------------------------------
create function public.internal_belehrung_dashboard_base(p_branch public.branch_enum)
returns table (
  applicant_id uuid,
  personalnummer text,
  exported_at timestamptz,
  first_name text,
  last_name text,
  cycle_status text,
  invited_at timestamptz,
  folgebelehrung_completed_at timestamptz,
  sicherheitsbelehrung_completed_at timestamptz,
  submitted_at timestamptz,
  next_renewal_due_on date,
  awaiting_first_invitation boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    e.applicant_id,
    e.personalnummer,
    e.exported_at,
    p.first_name,
    p.last_name,
    cc.status,
    cc.invited_at,
    cc.folgebelehrung_completed_at,
    cc.sicherheitsbelehrung_completed_at,
    cc.submitted_at,
    cc.next_renewal_due_on,
    (cc.status is null or cc.status = 'pending')
  from public.internal_belehrung_confirmed_exports(p_branch) e
  join public.applicant_profiles p on p.applicant_id = e.applicant_id
  left join public.internal_belehrung_current_cycles() cc on cc.applicant_id = e.applicant_id;
$$;

revoke all on function public.internal_belehrung_dashboard_base(public.branch_enum) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 2) OSH monitor: one row per OSH export record with its derived blocking reason
-- ---------------------------------------------------------------------
-- waiting_reason   only for status 'pending': the person is not (yet) a zvoove employee.
-- problem_reason   priority: reconciliation_required > mapping_missing > mapping_invalid > identity_changed >
--                  blocked > export_failed. 'blocked' = Package 3 holds the record back (block_reason set on a
--                  pending/failed row); it is one row per record, so a record that is blocked AND failed is listed
--                  once, as blocked, and block_reason is carried along on every listed row whatever its reason.
--                  A blocked record is not 'waiting for the employee' (waiting_reason stays null). Never for exported / in-flight records.
-- identity_mismatch  the zvoove employee id snapshotted by the last claim is no longer the employee the
--                  applicant's link points at (the link was changed after the claim): an identity question
--                  Office must see, whatever else blocks the record. Every applicant here has a link
--                  (internal_belehrung_confirmed_exports requires one), so a missing link cannot occur.
-- A mapping counts as valid only with its approval event (the table constraint is NOT VALID, so an
-- unapproved legacy row can exist and the export itself refuses it).
create function public.internal_belehrung_osh_monitor(p_branch public.branch_enum)
returns table (
  export_id uuid,
  applicant_id uuid,
  personalnummer text,
  first_name text,
  last_name text,
  training text,
  status text,
  last_error_code text,
  attempts integer,
  valid_from date,
  valid_to date,
  completed_at timestamptz,
  cycle_status text,
  created_at timestamptz,
  waiting_reason text,
  problem_reason text,
  identity_mismatch boolean,
  block_reason text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    x.id, x.applicant_id, b.personalnummer, b.first_name, b.last_name,
    x.training, x.status, x.last_error_code, x.attempts, x.valid_from, x.valid_to,
    sub.submitted_at, b.cycle_status, x.created_at,
    case
      when bl.br is not null and x.status in ('pending', 'failed') then null
      when x.status = 'pending' and l.resource_type = 'candidate' then 'candidate_not_converted'
      when x.status = 'pending' and l.resource_type = 'employee' and l.zvoove_resource_id is null
        then 'employee_not_resolved'
    end,
    case
      when x.status = 'reconciliation_required' then 'reconciliation_required'
      when x.status in ('pending', 'failed') and m.training is null then 'mapping_missing'
      when x.status in ('pending', 'failed') and m.approval_event_id is null then 'mapping_invalid'
      when x.status in ('pending', 'failed') and x.zvoove_employee_id is not null
           and l.zvoove_resource_id is distinct from x.zvoove_employee_id then 'identity_changed'
      when x.status in ('pending', 'failed') and bl.br is not null then 'blocked'
      when x.status = 'failed' then 'export_failed'
    end,
    (x.status in ('pending', 'failed', 'reconciliation_required')
      and x.zvoove_employee_id is not null
      and l.zvoove_resource_id is distinct from x.zvoove_employee_id),
    -- Package 3 (20261120150000) adds belehrung_osh_exports.block_reason. It is read through the row's JSON form
    -- so this migration applies with or without that column: NULL until Package 3 is deployed, its stored
    -- value afterwards. The value only ever decorates a row that is already listed; it never selects one.
    bl.br
  from public.belehrung_osh_exports x
  cross join lateral (select to_jsonb(x) ->> 'block_reason' as br) bl
  join public.internal_belehrung_dashboard_base(p_branch) b on b.applicant_id = x.applicant_id
  join public.belehrung_submissions sub on sub.id = x.submission_id
  left join lateral (
    select zl.applicant_id, zl.resource_type, zl.zvoove_resource_id
    from public.zvoove_links zl
    where zl.applicant_id = x.applicant_id
    order by zl.id
    limit 1
  ) l on true
  left join public.belehrung_osh_mappings m on m.training = x.training;
$$;

revoke all on function public.internal_belehrung_osh_monitor(public.branch_enum) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 3) Summary (all seven counts) — single implementation
-- ---------------------------------------------------------------------
create function public.internal_belehrung_dashboard_summary(p_branch public.branch_enum)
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
    (select count(*)
       from public.internal_belehrung_osh_monitor(p_branch) o
      where o.problem_reason is not null);
$$;

revoke all on function public.internal_belehrung_dashboard_summary(public.branch_enum) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 4) List — single implementation for all seven views
-- ---------------------------------------------------------------------
create function public.internal_belehrung_dashboard_list(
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
      from public.internal_belehrung_osh_monitor(p_branch) o
      where o.problem_reason is not null
    ),
    paged as (
      select f.* from filtered f
      order by f.completed_at desc, f.applicant_id, f.training
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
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
        ) order by pg.completed_at desc, pg.applicant_id, pg.training
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);
  end if;
end;
$$;

revoke all on function public.internal_belehrung_dashboard_list(public.branch_enum, text, integer, integer)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 5) Office RPCs — same names and parameters, widened result
-- ---------------------------------------------------------------------
-- The summary gains three columns, which a CREATE OR REPLACE cannot do: drop and recreate with the same grants.
drop function public.office_get_belehrungen_summary(public.branch_enum);

create function public.office_get_belehrungen_summary(
  p_office_branch public.branch_enum default null
)
returns table (
  count_exportiert bigint,
  count_geschickt bigint,
  count_noch_offen bigint,
  count_abgegeben bigint,
  count_einladungen bigint,
  count_wartet_auf_mitarbeiter bigint,
  count_osh_fehler bigint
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

  return query select * from public.internal_belehrung_dashboard_summary(p_office_branch);
end;
$$;

revoke all on function public.office_get_belehrungen_summary(public.branch_enum) from public, anon, authenticated;
grant execute on function public.office_get_belehrungen_summary(public.branch_enum) to service_role;

create or replace function public.office_list_belehrungen(
  p_view text,
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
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
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query select * from public.internal_belehrung_dashboard_list(p_office_branch, p_view, p_page, p_page_size);
end;
$$;

-- ---------------------------------------------------------------------
-- 6) Lohn RPCs — read-only, branch resolved from lohn_users
-- ---------------------------------------------------------------------
create function public.lohn_get_belehrungen_summary(p_lohn_user_id uuid)
returns table (
  count_exportiert bigint,
  count_geschickt bigint,
  count_noch_offen bigint,
  count_abgegeben bigint,
  count_einladungen bigint,
  count_wartet_auf_mitarbeiter bigint,
  count_osh_fehler bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum := public.internal_lohn_user_branch(p_lohn_user_id);
begin
  return query select * from public.internal_belehrung_dashboard_summary(v_branch);
end;
$$;

revoke all on function public.lohn_get_belehrungen_summary(uuid) from public, anon, authenticated;
grant execute on function public.lohn_get_belehrungen_summary(uuid) to service_role;

create function public.lohn_list_belehrungen(
  p_lohn_user_id uuid,
  p_view text,
  p_page integer default 1,
  p_page_size integer default 25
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
  v_branch public.branch_enum := public.internal_lohn_user_branch(p_lohn_user_id);
begin
  return query select * from public.internal_belehrung_dashboard_list(v_branch, p_view, p_page, p_page_size);
end;
$$;

revoke all on function public.lohn_list_belehrungen(uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.lohn_list_belehrungen(uuid, text, integer, integer) to service_role;
