# SEC-01 A: production rollout

Removes execution of four `SECURITY DEFINER` applicant functions from `public`, `anon` and `authenticated`; `service_role` (the application server) keeps it. Privileges only: no function is redefined, no data changes, no application build, restart or timer change. Every step needs the owner's approval; the owner runs it.

There is no migration ledger. Apply only this file, by hand. Do not apply other migrations with it and do not use a tool that applies all pending ones. The production checkout stays where it is.

## 1. Before: read-only check

Keep the output.

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'SEC01A_CHECK'
set search_path = public, extensions;
\echo '== four functions: before A anon and authenticated are t, after A f; service_role stays t'
select p.oid::regprocedure as function, has_function_privilege('anon', p.oid, 'execute') as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
       has_function_privilege('service_role', p.oid, 'execute') as service_role, p.proacl
from pg_proc p where p.pronamespace = 'public'::regnamespace
  and p.proname in ('complete_documents_step', 'create_applicant_recovery_token', 'update_additional_info', 'update_address')
order by 1::text;
\echo '== Reminder 2 functions: identical before and after'
select p.proname, md5(pg_get_functiondef(p.oid)) as definition, p.proacl from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('claim_automatic_document_reminder', 'internal_applicants_due_for_auto_archive', 'internal_applicant_reminder2_hold_until')
order by 1;
\echo '== all function definitions: identical before and after'
select count(*) as functions,
       md5(string_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')=' || md5(pg_get_functiondef(p.oid)), ','
           order by (p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')') collate "C") filter (where p.proname <> 'rls_auto_enable')) as fingerprint
from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
  and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e');
SEC01A_CHECK
```

Expected:

- four functions, one signature each; `service_role` `t`;
- Reminder 2: `claim_automatic_document_reminder` `c3042560db8eba61250e5b4006ae9601` (postgres, service_role), `internal_applicants_due_for_auto_archive` `e19b146fe09023cb90bea8020cbfd65a` (postgres), `internal_applicant_reminder2_hold_until` `d91f07bfd9b93e573cc1513b108e2235` (postgres);
- `functions` 359 (including `rls_auto_enable`), fingerprint `61c3a56b8d7580d091f5a15566c52a8b`. These hold while ADM-01 is not applied.

Stop if a function is missing, has a second signature, or a value differs.

## 2. Fetch the reviewed file (after merge)

`git fetch` and `git show` do not move the checkout.

```bash
cd /home/cedric/powerpeople-onboarding && git fetch origin && git show origin/main:supabase/migrations/20261201090000_sec01a_function_grants.sql > ~/sec01a.sql && echo "a0bcd652c2d081f2cf424d8573142e3a3d664674979060eec5c6d549078469c2  $HOME/sec01a.sql" | sha256sum -c
```

Continue only on `OK`.

## 3. Apply

One transaction. It rolls back completely if the result is not as intended, or after 5 seconds of waiting for a lock.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < ~/sec01a.sql
```

## 4. After

1. Run the check of step 1 again: `anon` and `authenticated` `f` for all four, `service_role` `t`; Reminder 2 rows, function count and fingerprint unchanged.
2. Watch the application journal for `42501`:

```bash
sudo journalctl -u powerpeople-onboarding.service --since "-30 min" --no-pager | grep -c 42501
```

Do not create recovery tokens or change applicant data to test.

## Recovery

- A failed apply changes nothing.
- All application calls use `service_role`. If the journal shows `42501` for one of the four functions, grant that function to `service_role` again, for example `grant execute on function public.update_address(uuid,text,text,text,text,text,text,text) to service_role;`.
- Restoring execution for `public`, `anon` or `authenticated` is not a rollback option.
- After a database restore or image upgrade, run step 1 again.

## Not covered

Other browser privileges (tables, default privileges, remaining functions) are SEC-01 B, reviewed separately. A does not establish whether the grants were ever used.
