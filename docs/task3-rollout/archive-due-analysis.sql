-- TASK3 archive: read-only explanation of who would qualify for the automatic archive.
-- Counts only; no names, ids or other applicant data are selected.
--
--   psql -v ON_ERROR_STOP=1 -At -F ' | ' -f archive-due-analysis.sql
--
-- Works before and after the TASK3 migrations (it only reads existing tables). 'due' mirrors the job's
-- rule: latest successful direct zvoove export (status success / already_current, resolved_at), counted in
-- Europe/Berlin calendar days, MINUS applicants with an unresolved partial_success export (the fifth TASK3
-- migration, 20261120130000: see internal_applicant_has_unresolved_partial_export). The 'unres' CTE below
-- re-implements that helper so this file can run before the migrations exist. Every query runs in a
-- read-only transaction.
set default_transaction_read_only = on;

select '== applicants with a successful direct export and no unresolved partial_success';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due;
select '== due today at 10 calendar days';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due where days_since >= 10;
select '== not yet due';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due where days_since < 10;
select '== age buckets of the due set (days since latest success)';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select case when days_since <= 14 then '10-14' when days_since <= 30 then '15-30' when days_since <= 45 then '31-45' else '>45' end as bucket, count(*) from due where days_since >= 10 group by 1 order by 1;
select '== would archive at other thresholds (for staged enabling)';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select t as days, (select count(*) from due where days_since >= t) from unnest(array[10,14,21,30,45,55]) t order by 1;
select '== applicants.status of the due set';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select a.status, count(*) from due d join public.applicants a on a.id = d.applicant_id where d.days_since >= 10 group by 1 order by 1;
select '== workflow status of the due set';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select coalesce(w.status::text, '(none)'), count(*) from due d left join public.applicant_office_workflow w on w.applicant_id = d.applicant_id where d.days_since >= 10 group by 1 order by 1;
select '== branch of the due set';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select p.branch, count(*) from due d join public.applicant_profiles p on p.applicant_id = d.applicant_id where d.days_since >= 10 group by 1 order by 1;
select '== imported from zvoove (inbound row)';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due d where d.days_since >= 10 and exists (select 1 from public.zvoove_inbound_candidates z where z.applicant_id = d.applicant_id);
select '== zvoove link resource type';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select coalesce(l.resource_type, '(no link)'), count(*) from due d left join public.zvoove_links l on l.applicant_id = d.applicant_id where d.days_since >= 10 group by 1 order by 1;
select '== latest successful status (success vs already_current)';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select t.status, count(*) from due d join lateral (select x.status from public.applicant_zvoove_export_attempts x where x.applicant_id = d.applicant_id and x.status in ('success', 'already_current') and x.resolved_at is not null order by x.resolved_at desc limit 1) t on true where d.days_since >= 10 group by 1;
select '== UNEXPECTED? due applicants with a LATER failed / partial_success / pending / uncertain attempt';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select x.status, coalesce(x.error_code, '-') as error_code, count(distinct d.applicant_id) as applicants, count(*) as attempts from due d join public.applicant_zvoove_export_attempts x on x.applicant_id = d.applicant_id and x.created_at > d.latest_success where d.days_since >= 10 group by 1, 2 order by 1, 2;
select '== UNEXPECTED? due applicants whose latest attempt of any kind is pending / uncertain / partial_success';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select l.status, count(*) from due d join lateral (select status from public.applicant_zvoove_export_attempts x where x.applicant_id = d.applicant_id order by created_at desc limit 1) l on true where d.days_since >= 10 and l.status in ('pending', 'verification_failed', 'partial_success') group by 1;
select '== with XLSX export history';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due d where d.days_since >= 10 and exists (select 1 from public.applicant_export_history h where h.applicant_id = d.applicant_id);
select '== with an onboarding suppression row';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due d where d.days_since >= 10 and exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = d.applicant_id);
select '== with open Nachreichung (document request)';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due d where d.days_since >= 10 and public.applicant_has_open_document_request(d.applicant_id, null);
select '== with Lohn review completed / not completed';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) filter (where exists (select 1 from public.lohn_review_completions l where l.applicant_id = d.applicant_id)) as completed, count(*) filter (where not exists (select 1 from public.lohn_review_completions l where l.applicant_id = d.applicant_id)) as not_completed from due d where d.days_since >= 10;
select '== with a submission receipt';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from due d where d.days_since >= 10 and exists (select 1 from public.submission_receipts r where r.applicant_id = d.applicant_id);
select '== applicants whose workflow is ''exported'' but have NO success / already_current attempt (TASK3 does not treat them as exported)';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select count(*) from public.applicant_office_workflow w where w.status = 'exported' and not exists (select 1 from public.applicant_zvoove_export_attempts t where t.applicant_id = w.applicant_id and t.status in ('success', 'already_current') and t.resolved_at is not null);
select '== applicants with an unresolved partial_success (blocked from the archive and from the outcome actions): total / of them with a completed export';
with unres as (
  -- a partial_success that no later attempt provably settles (same applicant and export context):
  --  (a) a later full-scope success / already_current, or
  --  (b) a later documents_only success AND the partial left outstanding documents AND all are settled
  select distinct p.applicant_id
  from public.applicant_zvoove_export_attempts p
  where p.status = 'partial_success'
    and not (
      exists (select 1 from public.applicant_zvoove_export_attempts y
              where y.applicant_id = p.applicant_id and y.scope = 'full' and y.status in ('success', 'already_current')
                and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
      or (
        exists (select 1 from public.applicant_zvoove_export_attempts y
                where y.applicant_id = p.applicant_id and y.scope = 'documents_only' and y.status = 'success'
                  and y.created_at > p.created_at and y.resolved_resource_type = p.resolved_resource_type
                  and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id)
        and exists (select 1 from public.applicant_zvoove_document_exports o
                    where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required'))
        and not exists (
          select 1 from public.applicant_zvoove_document_exports o
          where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
            and not exists (
              select 1 from (
                select l.status, l.reconciliation_resolved_at from public.applicant_zvoove_document_exports l
                where l.applicant_document_id is not distinct from o.applicant_document_id
                  and l.submission_receipt_id is not distinct from o.submission_receipt_id
                  and l.resolved_resource_type = o.resolved_resource_type and l.resolved_resource_id = o.resolved_resource_id
                  and l.created_at >= o.created_at
                order by l.created_at desc, l.id desc limit 1) lat
              where lat.status = 'success' or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null))
        )
      )
    )
),
due as (
  select a.id as applicant_id,
         (now() at time zone 'Europe/Berlin')::date - (x.c at time zone 'Europe/Berlin')::date as days_since,
         x.c as latest_success
  from public.applicants a
  join lateral (
    select max(t.resolved_at) as c
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
  ) x on x.c is not null
  where a.id not in (select applicant_id from unres)
)
select (select count(*) from unres) as unresolved_applicants,
       (select count(*) from unres u where exists (select 1 from public.applicant_zvoove_export_attempts t where t.applicant_id = u.applicant_id and t.status in ('success', 'already_current') and t.resolved_at is not null)) as with_completed_export;
