-- Office Dashboard Simplification + Export Status + Search Improvements.
--
-- Three closely related changes, one migration (they all touch either
-- office_workflow_status_enum or its dependent functions):
--
--  1. Dashboard: office_get_dashboard_summary drops attention_items
--     entirely (the "Benötigt Aufmerksamkeit" widget is removed) and
--     gains exported_applicants (the new "Exportiert" widget); counts
--     are otherwise unchanged — the "In Nachreichung" KPI card is a
--     display-only grouping of missing_info_requested + supplied,
--     computed client-side from the existing two separate counts, so
--     nothing here merges them at the database level.
--
--  2. Export: a real 'exported' workflow status. Today
--     office_record_applicant_export only ever validates 'export_ready'
--     and never changes workflow status at all — an export leaves the
--     applicant sitting at 'export_ready' forever, indistinguishable
--     from "never exported." This adds the missing transition,
--     'export_ready' -> 'exported', applied automatically inside the
--     same row-locked call that already records the export-history row
--     — no separate transition call, no duplicated eligibility logic.
--
--     Product decision: office_record_applicant_export's eligibility
--     check is widened to accept status in ('export_ready', 'exported')
--     — not narrowed to 'export_ready' only — so that re-exporting an
--     already-exported applicant keeps working exactly like the
--     existing, already-tested repeat-export/version-increment
--     behavior (tests/integration/database/office-export.test.ts).
--     Nothing in the UI exposes this: ExportActions/ApplicantTable's
--     batch-eligibility check both still gate on
--     workflowStatus === 'export_ready' only (unchanged), so an
--     already-exported applicant naturally disappears from every
--     export control in the UI. The RPC-level allowance is a deliberate
--     escape hatch for a future/manual re-generation need, not a
--     newly-exposed feature.
--
--     The transition only actually happens (status update + one
--     applicant_workflow_events row) the first time — i.e. only when
--     the locked row's current status is still 'export_ready'. A repeat
--     call against an already-'exported' row records a new export-
--     history row (version increments as before) but performs no
--     redundant self-transition/event, matching this project's existing
--     "no edge from a state to itself" convention
--     (20260818100000's own note).
--
--  3. Search: office_list_applicants gains three additional match
--     modes on top of its existing per-column ILIKE (first_name /
--     last_name / email, unchanged): a concatenated full-name match in
--     both "first last" and "last first" order, an applicant-id
--     substring match, and a normalized phone-number match against
--     applicant_profiles.contact_phone (not previously exposed to this
--     RPC at all). All four modes are OR'd into the same existing
--     v_search predicate — one search box, one query, no parallel
--     search path.
--
-- office_list_applicants' p_workflow_status also changes from a single
-- text value to a text[] — the only way for the "In Nachreichung" KPI
-- card to link to a list filtered by *both* missing_info_requested and
-- supplied at once without a second, parallel filtering mechanism. This
-- changes the function's argument-type list, so (matching this
-- project's own established pattern for that exact situation — see
-- 20260815090000/20260818100000's own comments on the same point) the
-- old 8-arg signature is dropped first rather than replaced in place.
--
-- Enum change note: office_workflow_status_enum needs a 5th value
-- ('exported') that this same migration's functions must reference
-- immediately (office_record_applicant_export's body,
-- office_get_dashboard_summary's new exported_applicants query).
-- Postgres does not allow a value added via plain
-- `alter type ... add value` to be used within the same transaction it
-- was added in — so, exactly like 20260818100000 before it, this uses
-- the rename-old/create-new/migrate-columns/drop-old pattern instead of
-- `add value`. Every existing row maps 1:1 to its own current value
-- (no collapsing, unlike 20260818100000's 6->4 migration) — 'exported'
-- is a brand new value no existing row can already hold.

-- ---------------------------------------------------------------------
-- 1) Enum swap.
-- ---------------------------------------------------------------------
alter type public.office_workflow_status_enum rename to office_workflow_status_enum_old;

create type public.office_workflow_status_enum as enum (
  'new', 'missing_info_requested', 'supplied', 'export_ready', 'exported'
);

alter table public.applicant_office_workflow
  add column status_new public.office_workflow_status_enum;

update public.applicant_office_workflow
set status_new = status::text::public.office_workflow_status_enum;

alter table public.applicant_office_workflow
  alter column status_new set not null;

alter table public.applicant_office_workflow
  drop column status;

alter table public.applicant_office_workflow
  rename column status_new to status;

grant select (status) on public.applicant_office_workflow to service_role;

alter table public.applicant_workflow_events
  drop constraint applicant_workflow_events_reason_required_for_clarification;

alter table public.applicant_workflow_events
  add column from_status_new public.office_workflow_status_enum,
  add column to_status_new public.office_workflow_status_enum;

update public.applicant_workflow_events
set
  from_status_new = from_status::text::public.office_workflow_status_enum,
  to_status_new = to_status::text::public.office_workflow_status_enum;

alter table public.applicant_workflow_events
  alter column to_status_new set not null;

alter table public.applicant_workflow_events
  drop column from_status,
  drop column to_status;

alter table public.applicant_workflow_events
  rename column from_status_new to from_status;

alter table public.applicant_workflow_events
  rename column to_status_new to to_status;

grant select (from_status, to_status) on public.applicant_workflow_events to service_role;

alter table public.applicant_workflow_events
  add constraint applicant_workflow_events_reason_required_for_clarification
  check (to_status <> 'missing_info_requested' or reason is not null);

-- Functions whose *return type* binds to the old type's OID must be
-- dropped before it can be dropped — same reasoning as 20260818100000's
-- own step 4. office_transition_applicant_workflow and
-- office_record_applicant_export both reference the enum only inside a
-- `declare` block (not a catalogued dependency) and so need no such
-- treatment for this reason; office_record_applicant_export is still
-- recreated below, but for behavioral reasons (the new transition),
-- not this one.
drop function public.office_get_applicant_workflow(uuid);
drop function public.office_get_applicant_workflow_history(uuid);

drop type public.office_workflow_status_enum_old;

create function public.office_get_applicant_workflow(
  p_applicant_id uuid
)
returns table (
  status public.office_workflow_status_enum,
  clarification_reason text,
  last_changed_by uuid,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    w.status,
    w.clarification_reason,
    w.last_changed_by,
    w.created_at,
    w.updated_at
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_workflow(uuid) from public;
revoke all on function public.office_get_applicant_workflow(uuid) from anon;
revoke all on function public.office_get_applicant_workflow(uuid) from authenticated;
grant execute on function public.office_get_applicant_workflow(uuid) to service_role;

create function public.office_get_applicant_workflow_history(
  p_applicant_id uuid
)
returns table (
  event_id uuid,
  from_status public.office_workflow_status_enum,
  to_status public.office_workflow_status_enum,
  changed_by uuid,
  reason text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    e.id as event_id,
    e.from_status,
    e.to_status,
    e.changed_by,
    e.reason,
    e.created_at
  from public.applicant_workflow_events e
  where e.applicant_id = p_applicant_id
  order by e.created_at asc;
end;
$$;

revoke all on function public.office_get_applicant_workflow_history(uuid) from public;
revoke all on function public.office_get_applicant_workflow_history(uuid) from anon;
revoke all on function public.office_get_applicant_workflow_history(uuid) from authenticated;
grant execute on function public.office_get_applicant_workflow_history(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 2) office_record_applicant_export — widened eligibility + the new
--    export_ready -> exported transition. Signature/return type
--    unchanged, so `create or replace`.
-- ---------------------------------------------------------------------
create or replace function public.office_record_applicant_export(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_generated_filename text
)
returns table (
  export_version integer,
  generated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.office_workflow_status_enum;
  v_trimmed_filename text;
  v_next_version integer;
  v_generated_at timestamptz;
begin
  v_trimmed_filename := btrim(p_generated_filename);
  if v_trimmed_filename is null or v_trimmed_filename = '' then
    raise exception 'generated filename is required' using errcode = 'P0004';
  end if;
  if char_length(v_trimmed_filename) > 255 then
    raise exception 'generated filename is too long' using errcode = 'P0004';
  end if;

  select status into v_status
  from public.applicant_office_workflow
  where applicant_id = p_applicant_id
  for update;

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

  -- Only a genuine export_ready -> exported transition performs the
  -- update and logs an event — a repeat export against an
  -- already-exported row is a no-op transition (same "no self-edge"
  -- convention as office_transition_applicant_workflow's own matrix).
  if v_status = 'export_ready' then
    update public.applicant_office_workflow
    set status = 'exported', last_changed_by = p_office_user_id
    where applicant_id = p_applicant_id;

    insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
    values (p_applicant_id, 'export_ready', 'exported', p_office_user_id, null);
  end if;

  return query select v_next_version, v_generated_at;
end;
$$;

revoke all on function public.office_record_applicant_export(uuid, uuid, text) from public;
revoke all on function public.office_record_applicant_export(uuid, uuid, text) from anon;
revoke all on function public.office_record_applicant_export(uuid, uuid, text) from authenticated;
grant execute on function public.office_record_applicant_export(uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 3) office_get_dashboard_summary — attention_items removed,
--    exported_applicants added. Return shape changes, so drop+create.
-- ---------------------------------------------------------------------
drop function public.office_get_dashboard_summary();

create function public.office_get_dashboard_summary()
returns table (
  count_new bigint,
  count_missing_info_requested bigint,
  count_supplied bigint,
  count_export_ready bigint,
  recently_submitted jsonb,
  export_ready_applicants jsonb,
  exported_applicants jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with workflow_counts as (
    select
      count(*) filter (where w.status = 'new') as c_new,
      count(*) filter (where w.status = 'missing_info_requested') as c_missing_info_requested,
      count(*) filter (where w.status = 'supplied') as c_supplied,
      count(*) filter (where w.status = 'export_ready') as c_export_ready
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    where a.status = 'submitted'
  ),
  recent_submitted as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.submitted_at,
      w.status as workflow_status
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
    order by a.submitted_at desc
    limit 10
  ),
  export_ready as (
    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      w.updated_at as export_ready_at
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'export_ready'
      and a.status = 'submitted'
    order by w.updated_at desc
  ),
  exported as (
    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      w.updated_at as exported_at
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'exported'
      and a.status = 'submitted'
    order by w.updated_at desc
  )
  select
    (select c_new from workflow_counts),
    (select c_missing_info_requested from workflow_counts),
    (select c_supplied from workflow_counts),
    (select c_export_ready from workflow_counts),
    coalesce((select jsonb_agg(row_to_json(recent_submitted)) from recent_submitted), '[]'::jsonb),
    coalesce((select jsonb_agg(row_to_json(export_ready)) from export_ready), '[]'::jsonb),
    coalesce((select jsonb_agg(row_to_json(exported)) from exported), '[]'::jsonb);
end;
$$;

revoke all on function public.office_get_dashboard_summary() from public;
revoke all on function public.office_get_dashboard_summary() from anon;
revoke all on function public.office_get_dashboard_summary() from authenticated;
grant execute on function public.office_get_dashboard_summary() to service_role;

-- ---------------------------------------------------------------------
-- 4) office_normalize_phone_national — small reusable helper for the
--    new phone-number search mode. Digits-only, then a leading
--    international-dialing prefix ('00') is dropped, then a leading
--    German country code ('49') is folded to the national trunk prefix
--    ('0') — so "+49 176 1234567", "0049 176 1234567" and
--    "0176 1234567" all normalize to the same "01761234567" and match
--    each other via substring comparison. Anything not recognizable as
--    a German number (no country code, already national) is left as
--    plain digits, which still matches on a literal digit-substring
--    search either way. Immutable/SQL, not plpgsql: it's a pure string
--    transform, safe to call directly from office_list_applicants' own
--    query rather than duplicating this logic inline.
-- ---------------------------------------------------------------------
create or replace function public.office_normalize_phone_national(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when d ~ '^0049' then '0' || substring(d from 5)
    when d ~ '^49'   then '0' || substring(d from 3)
    else d
  end
  from (select regexp_replace(coalesce(p_value, ''), '[^0-9]', '', 'g') as d) as digits
$$;

revoke all on function public.office_normalize_phone_national(text) from public;
revoke all on function public.office_normalize_phone_national(text) from anon;
revoke all on function public.office_normalize_phone_national(text) from authenticated;
grant execute on function public.office_normalize_phone_national(text) to service_role;

-- ---------------------------------------------------------------------
-- 5) office_list_applicants — search predicate extended (concatenated
--    full name both orders, applicant-id substring, normalized phone),
--    p_workflow_status becomes an array. Argument-type list changes
--    (text -> text[] for the last parameter), so the old signature is
--    dropped first, same pattern as before.
-- ---------------------------------------------------------------------
drop function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
);

create function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc',
  p_workflow_status text[] default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_search text;
  v_normalized_phone_search text;
  v_sort_dir text;
  v_offset integer;
  v_workflow_statuses public.office_workflow_status_enum[];
  v_status_value text;
begin
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  if p_sort_by is null or p_sort_by not in ('name', 'status', 'last_activity', 'created') then
    raise exception 'unsupported sort_by value' using errcode = 'P0004';
  end if;

  v_sort_dir := lower(coalesce(p_sort_dir, ''));
  if v_sort_dir not in ('asc', 'desc') then
    raise exception 'unsupported sort_dir value' using errcode = 'P0004';
  end if;

  if p_workflow_status is not null then
    foreach v_status_value in array p_workflow_status
    loop
      if v_status_value not in (
        'new', 'missing_info_requested', 'supplied', 'export_ready', 'exported'
      ) then
        raise exception 'unsupported workflow_status value' using errcode = 'P0004';
      end if;
    end loop;
    select array_agg(x::public.office_workflow_status_enum)
      into v_workflow_statuses
      from unnest(p_workflow_status) as x;
  end if;

  v_search := nullif(btrim(p_search), '');
  v_normalized_phone_search := nullif(public.office_normalize_phone_national(coalesce(v_search, '')), '');
  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      a.status,
      a.current_step,
      p.current_status,
      a.last_activity_at,
      a.created_at,
      w.status as workflow_status
    from public.applicants a
    left join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where
      (
        (p_status is not null and a.status = p_status)
        or (p_status is null and a.status <> 'archived')
      )
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
        or (coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) ilike '%' || v_search || '%'
        or (coalesce(p.last_name, '') || ' ' || coalesce(p.first_name, '')) ilike '%' || v_search || '%'
        or a.id::text ilike '%' || v_search || '%'
        or (
          v_normalized_phone_search is not null
          and public.office_normalize_phone_national(p.contact_phone) ilike '%' || v_normalized_phone_search || '%'
        )
      )
      and (p_current_status is null or p.current_status = p_current_status)
      and (v_workflow_statuses is null or w.status = any(v_workflow_statuses))
  ),
  counted as (
    select count(*) as row_count from filtered
  ),
  paged as (
    select *
    from filtered
    order by
      case when p_sort_by = 'name' and v_sort_dir = 'asc'
        then coalesce(last_name, '') || coalesce(first_name, '') end asc,
      case when p_sort_by = 'name' and v_sort_dir = 'desc'
        then coalesce(last_name, '') || coalesce(first_name, '') end desc,
      case when p_sort_by = 'status' and v_sort_dir = 'asc' then status end asc,
      case when p_sort_by = 'status' and v_sort_dir = 'desc' then status end desc,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'asc' then last_activity_at end asc nulls last,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'desc' then last_activity_at end desc nulls last,
      case when p_sort_by = 'created' and v_sort_dir = 'asc' then created_at end asc,
      case when p_sort_by = 'created' and v_sort_dir = 'desc' then created_at end desc,
      applicant_id asc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[]
) from public;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[]
) from anon;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[]
) from authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[]
) to service_role;
