-- BEL-P4: validated mapping from a Belehrung training to a zvoove OSH catalog entry.
--
-- The OSH catalog keys for the two trainings (observed: Safety "4", Health "2.1") are NOT verified
-- against zvoove's catalog, so NOTHING is seeded: the table is EMPTY by default and an OSH export
-- (BEL-P5) refuses to run for a training with no row here. A row is written only by
-- internal_belehrung_osh_mapping_validate, called by application code after it has read the live
-- catalog and found the exact (type, key, name) entry; validated_at/validated_by are the record of
-- that human-approved step.
--
-- Security: RLS on, no policy, every default privilege revoked; service_role may SELECT only and
-- write solely through the SECURITY DEFINER function.

create table public.belehrung_osh_mappings (
  training text primary key
    check (training in ('sicherheit', 'folgebelehrung')),
  osh_type text not null
    check (osh_type in ('safety', 'health')),
  -- zvoove POST/PUT limit: key maxLength 10.
  osh_key text not null
    check (length(btrim(osh_key)) between 1 and 10 and osh_key = btrim(osh_key)),
  catalog_name text not null
    check (length(btrim(catalog_name)) > 0),
  validated_at timestamptz not null default now(),
  validated_by text not null
    check (length(btrim(validated_by)) > 0)
);

alter table public.belehrung_osh_mappings enable row level security;

revoke all on table public.belehrung_osh_mappings from public;
revoke all on table public.belehrung_osh_mappings from anon;
revoke all on table public.belehrung_osh_mappings from authenticated;
revoke all on table public.belehrung_osh_mappings from service_role;

grant select on public.belehrung_osh_mappings to service_role;

create function public.internal_belehrung_osh_mapping_validate(
  p_training text,
  p_osh_type text,
  p_osh_key text,
  p_catalog_name text,
  p_validated_by text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_training is null or p_training not in ('sicherheit', 'folgebelehrung')
     or p_osh_type is null or p_osh_type not in ('safety', 'health')
     or p_osh_key is null or length(btrim(p_osh_key)) not between 1 and 10
     or p_catalog_name is null or length(btrim(p_catalog_name)) = 0
     or p_validated_by is null or length(btrim(p_validated_by)) = 0 then
    raise exception 'invalid OSH mapping input' using errcode = 'P0004';
  end if;

  insert into public.belehrung_osh_mappings
    (training, osh_type, osh_key, catalog_name, validated_at, validated_by)
  values
    (p_training, p_osh_type, btrim(p_osh_key), p_catalog_name, now(), p_validated_by)
  on conflict (training) do update
    set osh_type = excluded.osh_type,
        osh_key = excluded.osh_key,
        catalog_name = excluded.catalog_name,
        validated_at = excluded.validated_at,
        validated_by = excluded.validated_by;
end;
$$;

revoke all on function public.internal_belehrung_osh_mapping_validate(text, text, text, text, text) from public;
revoke all on function public.internal_belehrung_osh_mapping_validate(text, text, text, text, text) from anon;
revoke all on function public.internal_belehrung_osh_mapping_validate(text, text, text, text, text) from authenticated;
grant execute on function public.internal_belehrung_osh_mapping_validate(text, text, text, text, text) to service_role;
