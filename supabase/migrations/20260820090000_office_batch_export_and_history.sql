-- Office Batch Export + Export History (Ticket: Batch Export + Export
-- History). Adds two additive RPCs on top of the existing Export v1
-- schema (20260816090000_office_export_history.sql) — no new table, and
-- neither applicant_export_history nor office_record_applicant_export
-- is modified. Both are consumed by lib/office/*-export* services and
-- are never granted to anon/authenticated, same posture as every other
-- Office RPC.

-- ---------------------------------------------------------------------
-- office_get_applicant_export_history — read-only, newest first.
-- ---------------------------------------------------------------------
-- Mirrors office_get_applicant_workflow_history's own shape and grant
-- pattern (20260814090000_office_applicant_review_workflow.sql) for the
-- new "Exportverlauf" UI. generated_by is resolved to
-- office_users.full_name here, server-side, rather than ever handing
-- the browser a raw auth.users id to render — this SECURITY DEFINER
-- function reads office_users beyond its own "read own row only" RLS
-- policy exactly the same way every other admin RPC in this codebase
-- already reads applicants/applicant_documents beyond their direct
-- grants (RLS restricts `authenticated`'s own direct access; it never
-- restricts a SECURITY DEFINER function running as its owner). A
-- generated_by that no longer resolves to an office_users row (e.g. the
-- auth.users row was deleted, which applicant_export_history.generated_by
-- reacts to with `on delete set null`) surfaces as a null
-- generated_by_name, not a raw id — the application layer maps that to
-- a fixed placeholder, matching this project's existing convention of
-- never rendering a raw UUID in the Office UI.
create function public.office_get_applicant_export_history(
  p_applicant_id uuid
)
returns table (
  export_id uuid,
  generated_at timestamptz,
  generated_filename text,
  export_version integer,
  generated_by_name text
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
    h.id as export_id,
    h.generated_at,
    h.generated_filename,
    h.export_version,
    u.full_name as generated_by_name
  from public.applicant_export_history h
  left join public.office_users u on u.id = h.generated_by
  where h.applicant_id = p_applicant_id
  order by h.generated_at desc, h.export_version desc;
end;
$$;

revoke all on function public.office_get_applicant_export_history(uuid) from public;
revoke all on function public.office_get_applicant_export_history(uuid) from anon;
revoke all on function public.office_get_applicant_export_history(uuid) from authenticated;
grant execute on function public.office_get_applicant_export_history(uuid) to service_role;

-- ---------------------------------------------------------------------
-- office_record_batch_applicant_export — atomic, all-or-nothing.
-- ---------------------------------------------------------------------
-- Records one applicant_export_history row per applicant for a batch
-- export, called by lib/office/batch-export-service.ts only *after* the
-- outer batch ZIP buffer has been fully, successfully generated in
-- memory — same "never record a history row for a package that doesn't
-- exist" ordering office_record_applicant_export's own header comment
-- already documents for the single-export path.
--
-- Deliberately does NOT reimplement eligibility checking, workflow-row
-- locking, or version computation: it calls the existing, unmodified
-- office_record_applicant_export once per applicant inside the loop
-- below, so that logic continues to live in exactly one place. Because
-- a function invoked from inside another PL/pgSQL function shares the
-- same transaction, any exception office_record_applicant_export raises
-- (P0002 workflow not found, P0003 not export_ready, P0004 invalid
-- filename) propagates unhandled out of this function too, rolling back
-- every row this loop already inserted for earlier applicants in the
-- same call — true all-or-nothing at the database level, not something
-- the application layer has to simulate with manual compensating
-- deletes. This is the product decision behind batch export's failure
-- semantics: one no-longer-export_ready applicant aborts the entire
-- batch's history recording, never a partial write.
--
-- p_applicant_ids is processed in ascending sorted order, not input
-- order: this fixes the relative order in which workflow-row locks are
-- acquired across concurrent calls that share an applicant (two
-- overlapping batches, or a batch overlapping a concurrent single
-- export) — the standard, minimal way to prevent a classic A-waits-for-
-- B/B-waits-for-A deadlock between two multi-row lock acquisitions
-- without introducing a separate lock-ordering table.
--
-- Duplicate/null applicant ids are rejected outright (P0004) rather
-- than silently deduplicated — lib/office/batch-export-service.ts
-- already deduplicates client-supplied ids before this RPC is ever
-- called, so reaching this function with a duplicate would indicate a
-- caller bug, not a normal input to paper over.
create function public.office_record_batch_applicant_export(
  p_applicant_ids uuid[],
  p_office_user_id uuid,
  p_generated_filename text
)
returns table (
  applicant_id uuid,
  export_version integer,
  generated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_total_count integer;
  v_distinct_count integer;
  v_sorted_ids uuid[];
  v_id uuid;
  v_version integer;
  v_generated_at timestamptz;
begin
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
    from public.office_record_applicant_export(v_id, p_office_user_id, p_generated_filename) r;

    applicant_id := v_id;
    export_version := v_version;
    generated_at := v_generated_at;
    return next;
  end loop;

  return;
end;
$$;

revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text) from public;
revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text) from anon;
revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text) from authenticated;
grant execute on function public.office_record_batch_applicant_export(uuid[], uuid, text) to service_role;
