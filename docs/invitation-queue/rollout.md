# Invitation queue: only claimable invitations, oldest first

Preventive maintenance. Production P16 on 2026-12-02: 0 pending, failed or claimed invitations, 0 never claimable. No
incident, no urgency, independent of any branch activation or mapping. Every production step needs the owner's
approval; the owner runs it.

## What changes

The invitation pass (`runZvooveInvitationProcessingPass`, run by the discovery timer every 10 seconds) used to read 20
rows in status pending, failed or claimed with no ordering and no eligibility check, then ask
`claim_zvoove_invitation` for each. A row that can never be claimed again (applicant no longer in progress, archived,
suppressed, operational outcome) or one still inside the failed back-off stays in that set. With 20 or more of them a
new invitation need not be picked up, and the choice among the rest is arbitrary.

| Part | Change |
|---|---|
| `20261205080000_zvoove_invitation_list_claimable.sql` | One new read-only function `public.zvoove_invitation_list_claimable(integer)`. It repeats the WHERE clause of `claim_zvoove_invitation` exactly, orders by last attempt (never attempted: creation time), then id, and caps the batch at 1 to 100. Owner postgres, executable by postgres and `service_role` only. Nothing existing is altered |
| `lib/zvoove/invitation/processing-service.ts` | The pass lists through that function. Claiming, sending, recording and every duplicate-send protection are untouched |

Not part of it: timers, environment, nginx, mappings, accounts, settings, any existing function or row.

## Tests

- 18 database tests: every eligibility clause, retry back-off, stale claims, blocked, sent, suppressed and archived
  rows, deterministic order (ties fall back to the id), batch limits against one snapshot, 22 stuck rows and a mix of
  blocked, sent and suppressed rows not crowding out an eligible one at limit 20, concurrent claims (exactly one
  winner) and two workers listing at once (each invitation claimed once), row-by-row parity with
  `claim_zvoove_invitation`, argument checks, exact privileges and owner, and no write by the function.
- Unit tests for the pass: call shape, order preserved, one failing invitation does not stop the batch, list failure
  yields zero attempted.
- Replacing the function with the old unfiltered selection makes 9 of the first 11 tests fail.

## Coordination with SEC-01 B

SEC-01 B (database privilege hardening) is a separate, unmerged change in its own branch. This function is compatible
and the two can be applied in either order:

- It revokes EXECUTE from PUBLIC, anon and authenticated explicitly and grants service_role, which is what SEC-01 B
  asserts for every function in `public` (its migration refuses any remaining grant to a browser role, and its
  browser-privileges test fails for a function that is not revoked).
- SEC-01 B uses file name `20261205090000_sec01b_privilege_hardening.sql`; this file is `20261205080000`, so the
  names differ. There is no migration ledger: apply each by hand.
- SEC-01 B's preflight fingerprints all function definitions. Whichever of the two is applied first changes that
  fingerprint for the other: take SEC-01 B's "before" snapshot after this migration if this one goes first, and
  expect exactly one added function (`zvoove_invitation_list_claimable`) in any comparison.
- The migration is a plain `CREATE FUNCTION`; it never touches default privileges, so it does not interfere with
  SEC-01 B's `ALTER DEFAULT PRIVILEGES`.

## Order

**Migration first, then the application.** An application that calls the function before it exists lists no
invitations, so no invitation is sent until the migration is applied. The previous application ignores the function.
There is no migration ledger. Do not apply other migrations with this one and do not use a tool that applies all
pending ones.

`<MERGE_SHA>` is the approved merge commit on `main`; CI on `main` must be green for it.

## 1. Preflight (read-only)

```bash
cd /home/cedric/powerpeople-onboarding && git rev-parse HEAD && git --no-optional-locks status --porcelain | head -n 20 && systemctl is-active powerpeople-onboarding.service powerpeople-zvoove-discovery.timer
```

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'QUEUE_PREFLIGHT'
\echo '== 1. the function must not exist yet (0 rows); a second run of the migration would fail'
select p.oid::regprocedure from pg_proc p where p.proname = 'zvoove_invitation_list_claimable';
\echo '== 2. role and owner of the functions it mirrors: owner postgres, grantees postgres and service_role only'
select p.proname, pg_get_userbyid(p.proowner) as owner, p.proacl
from pg_proc p where p.pronamespace = 'public'::regnamespace
  and p.proname in ('claim_zvoove_invitation', 'zvoove_invitation_failed_backoff_threshold', 'zvoove_invitation_claim_staleness_threshold', 'zvoove_invitation_reconcile')
order by 1;
\echo '== 3. definitions of the claim rule. Expected on a database built from these migrations:'
\echo '       claim_zvoove_invitation                     efe170789511370e31084f6f2f750ef9'
\echo '       zvoove_invitation_claim_staleness_threshold e0ebb3146e6901a82e89cddd18095898'
\echo '       zvoove_invitation_failed_backoff_threshold  97b2aee45a2aaddc0beae1638290f7d5'
\echo '     A different value means the claim rule in production differs from the repository: STOP and compare it with'
\echo '     the WHERE clause of the new function before going on.'
select p.proname, md5(p.prosrc) from pg_proc p where p.pronamespace = 'public'::regnamespace
  and p.proname in ('claim_zvoove_invitation', 'zvoove_invitation_failed_backoff_threshold', 'zvoove_invitation_claim_staleness_threshold')
order by 1;
\echo '== 4. default privileges for objects postgres creates (SEC-01 B changes these later; nothing to do here)'
select d.defaclobjtype, d.defaclnamespace::regnamespace, d.defaclacl from pg_default_acl d where d.defaclrole = 'postgres'::regrole;
\echo '== 5. the queue today (P16): rows the pass selects from, and how many can never be claimed'
select count(*) as rows_the_pass_selects_from,
       count(*) filter (where a.status is distinct from 'in_progress'
         or exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = i.applicant_id)
         or exists (select 1 from public.applicant_operational_outcomes o where o.applicant_id = i.applicant_id)
         or exists (select 1 from public.applicant_archives r where r.applicant_id = i.applicant_id)) as never_claimable_now
from public.applicant_invitations i left join public.applicants a on a.id = i.applicant_id
where i.status in ('pending', 'failed', 'claimed');
\echo '== 6. all function definitions, before (compare after: exactly one function more)'
select count(*) as functions,
       md5(string_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')=' || md5(pg_get_functiondef(p.oid)), ','
           order by (p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')') collate "C") filter (where p.proname <> 'rls_auto_enable')) as fingerprint
from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f';
QUEUE_PREFLIGHT
```

Go only if: block 1 returns no row; block 2 shows owner `postgres` and grantees `postgres` and `service_role` only (the
migration refuses to run as another role and rolls back unless the result is exactly that); block 3 matches.

## 2. Extract and check the file (changes nothing in the checkout)

```bash
cd /home/cedric/powerpeople-onboarding && git fetch origin && mkdir -p -m 700 ~/backups/queue-files && git show "<MERGE_SHA>:supabase/migrations/20261205080000_zvoove_invitation_list_claimable.sql" > ~/backups/queue-files/20261205080000_zvoove_invitation_list_claimable.sql && (cd ~/backups/queue-files && sha256sum *.sql)
```

Expected:

```
d8317de686f8662d5ca875b0224e1b895c44d2f4a8f5645812260df1cd08dede  20261205080000_zvoove_invitation_list_claimable.sql
```

No data changes, so no data backup is needed for this step; keep the most recent verified backup in mind for the
deployment as for any other.

## 3. Apply the migration (approval required)

One transaction, once. A second run fails and changes nothing.

```bash
docker exec -i -e PGOPTIONS='-c lock_timeout=5s' supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < ~/backups/queue-files/20261205080000_zvoove_invitation_list_claimable.sql
```

Expected output: `DO`, `CREATE FUNCTION`, `REVOKE` three times, `GRANT`, `DO`, no error. The migration rolls itself back
unless the function is owned by the same role as `claim_zvoove_invitation` and only that owner and `service_role` can
execute it.

## 4. Verify the function (read-only)

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'QUEUE_VERIFY'
select p.oid::regprocedure as function, pg_get_userbyid(p.proowner) as owner, p.prosecdef as security_definer, p.proconfig, p.proacl,
       has_function_privilege('anon', p.oid, 'execute') as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
       has_function_privilege('service_role', p.oid, 'execute') as service_role
from pg_proc p where p.proname = 'zvoove_invitation_list_claimable';
\echo '== what the pass would now take (count only, at most 20)'
select count(*) as claimable_now from public.zvoove_invitation_list_claimable(20);
\echo '== function count after: one more than in the preflight'
select count(*) as functions from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f';
QUEUE_VERIFY
```

Expected: owner `postgres`, `security_definer` `t`, `proacl` `{postgres=X/postgres,service_role=X/postgres}`, `anon` `f`,
`authenticated` `f`, `service_role` `t`; `claimable_now` is 0 while there is no pending, failed or claimed invitation,
otherwise at most the number P16 reported; the function count is one more than in the preflight. If anything differs,
do not deploy the application; see the rollback.

## 5. Deploy the application (approval required)

The migration is already applied (block 4 passed). No package, environment, timer or nginx change. Note the current
commit as `<PREVIOUS_SHA>` before the checkout.

```bash
cd /home/cedric/powerpeople-onboarding && git checkout --detach <MERGE_SHA> && npm run build
```

Do not restart if the build fails.

```bash
sudo systemctl restart powerpeople-onboarding.service && sleep 10 && systemctl is-active powerpeople-onboarding.service
```

## 6. Verify the application

```bash
systemctl is-active powerpeople-zvoove-discovery.timer && systemctl list-timers 'powerpeople-*' --no-pager
```

```bash
sudo journalctl -u powerpeople-onboarding.service --since "-15 min" --no-pager | grep -cE 'zvoove_invitation_list_pending_failed|zvoove_invitation_pass_aborted'
```

Expected: timer `active`, the same eight timers, and `0`. A non-zero count means the pass cannot list invitations (for
example the function is missing or not executable by `service_role`): roll back the application at once.

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -c "select continuity, outcome, failure_code, started_at from public.zvoove_discovery_sweeps order by started_at desc limit 5"
```

Expected: new sweeps `healthy` and `succeeded`. The next real invitation is the end-to-end proof: it is created by
the pass, sent and recorded as before. Nothing sends a test invitation.

## Rollback

Application first, function second, and only in this order.

```bash
cd /home/cedric/powerpeople-onboarding && git checkout --detach <PREVIOUS_SHA> && npm run build && sudo systemctl restart powerpeople-onboarding.service
```

The previous application does not use the function; leaving it in place is harmless and is the normal rollback. To
remove it as well, only after the previous application is running and verified:

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 -c "drop function public.zvoove_invitation_list_claimable(integer)"
```

**Never drop the function while the new application is running**: the pass would list nothing and no invitation
would be sent until the application is rolled back too.

## If the claim rule changes later

The function must change in the same migration. The parity test in
`tests/integration/database/zvoove-invitation-list-claimable.test.ts` fails otherwise.
