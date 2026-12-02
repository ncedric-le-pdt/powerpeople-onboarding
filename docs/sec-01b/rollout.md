# SEC-01 B: production rollout

Removes the broad database privileges of the browser roles `anon` and `authenticated` in schema `public` (tables including
`TRUNCATE`, sequences, three functions, default privileges of `postgres`). Afterwards they hold one thing: `authenticated`
may read `id, full_name, branch` (and `role` of `office_users`) of the two staff tables, limited by row security to the
signed-in user's own active row. `service_role` (the application server) and `postgres` lose nothing.

Privileges only: no object is redefined, no owner changes, no row changes. No build, restart, environment or timer change;
the application keeps running. Every step needs the owner's approval; the owner runs it. Independent of the SEC-01-HF
release and of the V2/V3 dependency work.

There is no migration ledger. Apply only this one file, by hand. Do not apply other migrations with it and do not use a
tool that applies all pending ones. The production checkout stays where it is.

## Why a preflight

A `REVOKE` by a role that neither owns an object nor made the grant only prints a warning and leaves the grant. Production
has at least one function owned by `supabase_admin`, and `postgres` is not a member of that role (this stopped the first
ADM-01 apply). The migration therefore refuses to run, and changes nothing, if a browser grant exists that `postgres`
cannot remove, and it names the object. The preflight shows this in advance and prints the exact statements for the
owner to run as `supabase_admin`.

## 1. Backup and a record of the old privileges

Continue only on `BACKUP OK`.

```bash
(
set -euo pipefail
trap 'rc=$?; [ "$rc" -eq 0 ] || echo "BACKUP FAILED (exit $rc)"' EXIT
umask 077
D="$HOME/backups/pp-before-sec01b-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$HOME/backups"
mkdir "$D"
docker exec supabase-db pg_dump -U postgres -Fc postgres > "$D/full.dump"
test -s "$D/full.dump"
docker exec -i supabase-db pg_restore -f /dev/null < "$D/full.dump"
docker exec supabase-db pg_dump -U postgres --schema-only --no-owner postgres > "$D/schema.sql"
test -s "$D/schema.sql"
( cd "$D" && sha256sum full.dump schema.sql > SHA256SUMS && sha256sum -c SHA256SUMS )
echo "BACKUP OK: $D"
)
```

`schema.sql` contains every grant as it is today: the exact record of what is removed.

## 2. Preflight (read only)

First, once, before any owner statement: the baseline. It refuses to overwrite an existing file, so a repeat of this
step cannot replace it.

```bash
cd /home/cedric/powerpeople-onboarding && git fetch origin && git show origin/main:docs/sec-01b/preflight.sql > ~/sec01b-preflight.sql && (set -o noclobber; docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 < ~/sec01b-preflight.sql > ~/sec01b-preflight.baseline) && echo BASELINE SAVED
```

Then read it (this command can be repeated):

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 < ~/sec01b-preflight.sql | tee ~/sec01b-preflight.current
```

Stop and send me the output unless:

- section 0: `postgres`, PostgreSQL 17;
- section 1: verdict **PASS**. On **FAIL** go to "If the verdict is FAIL" below;
- section 2 lists only objects already known (`internal_information_request_assert_scope` owned by `supabase_admin`);
- section 3 (before the migration): browser-executable functions are only `set_updated_at`,
  `derive_is_eu_citizen_from_nationality` and `rls_auto_enable` (platform function; no event trigger attached, owner's
  report of 26 November, see section 8). A function that belongs to an extension never appears here;
- section 6: no table without row security, no view;
- section 5: `office_users` and `lohn_users` have no whole-table privilege for any browser role.

Anything else: stop.

### If the verdict is FAIL

Section 1b lists what `postgres` cannot remove: statements to run as `supabase_admin`, with two flags,
`postgres_keeps` and `service_role_keeps`, saying whether that role keeps access to the object without PUBLIC.

- Where `postgres` would lose access (`postgres_keeps = f`) a `grant execute ... to postgres` line comes first: the
  `SECURITY DEFINER` functions owned by `postgres` call that object.
- `service_role_keeps = f` is intended for internal helper functions the application must not call
  (`internal_information_request_assert_scope`). For any object the application calls, stop and send me the output.

Write the statements to a file, read every line, and continue only if all are attributed to `supabase_admin` and name
objects you recognize:

```bash
awk '/^\\echo .== 1b\./ {on=1; next} on && /^\\echo/ {exit} on && !/^--/ {print}' ~/sec01b-preflight.sql | docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -At -F '|' -v ON_ERROR_STOP=1 | tee ~/sec01b-owner-statements.txt
cut -d'|' -f1 ~/sec01b-owner-statements.txt | sort -u
{ echo "set search_path = public, extensions;"; awk -F'|' '$1 == "supabase_admin" {print $2}' ~/sec01b-owner-statements.txt; } > ~/sec01b-owner-statements.sql
```

The second command must print only `supabase_admin`. Then run the file as that role:

```bash
docker exec -i supabase-db psql -U supabase_admin -d postgres -X -1 -v ON_ERROR_STOP=1 < ~/sec01b-owner-statements.sql
```

Compare the effective rights (section 10) with the baseline. Only `service_role` lines marked `<` for the helper
functions named above may differ; any `postgres` line, or any function the application calls, means stop and send me
both files:

```bash
diff <(sed -n '/^== 10\./,$p' ~/sec01b-preflight.baseline) <(docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 < ~/sec01b-preflight.sql | sed -n '/^== 10\./,$p') && echo EFFECTIVE RIGHTS UNCHANGED
```

Repeat the read until the verdict is PASS.

## 3. Fetch the reviewed file (after merge) and apply

`git fetch` and `git show` do not move the checkout.

```bash
cd /home/cedric/powerpeople-onboarding && git fetch origin && git show origin/main:supabase/migrations/20261205090000_sec01b_privilege_hardening.sql > ~/sec01b.sql && echo "abc67b142265f17d591ab6eab385a6fdb90d1e9d72745b66e8de83ea03cd5747  $HOME/sec01b.sql" | sha256sum -c
```

Continue only on `OK`. One transaction: it rolls back completely if a check fails or after 5 seconds of waiting for a lock.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < ~/sec01b.sql
```

No `WARNING` is expected: only objects that carry a browser or PUBLIC grant are touched. An `ERROR` means nothing changed.
Two are anticipated:

- `browser grants that postgres cannot revoke ...`: go back to step 2 and run the statements for the objects it names;
- `a role that runs application code would lose privileges ...`: a right held only through PUBLIC by `service_role` or by
  an owner of application objects. Send me the text; the fix is an explicit `grant execute|select|usage ... to <role>`
  on that object, then apply again.

## 4. After

1. Run the preflight again into `~/sec01b-preflight.after`: verdict PASS; section 3 empty; section 4 lists only the two
   `authenticated SELECT` rows for `office_users` and `lohn_users` (and no sequence); section 5 shows `authenticated`
   selecting `id,full_name,branch,role` of `office_users` and `id,full_name,branch` of `lohn_users` and nothing else; section 8 shows no default privilege of `postgres` for `anon` or `authenticated`; **section 9
   identical to the baseline** (function definitions and owners, `service_role` grants), and **section 10 identical to the
   baseline** except the helper lines already accepted in step 2 (a diff of that section is empty after the owner step):

   ```bash
   docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 < ~/sec01b-preflight.sql | tee ~/sec01b-preflight.after; diff <(sed -n '/^== 9\./,/^== 10\./p' ~/sec01b-preflight.baseline) <(sed -n '/^== 9\./,/^== 10\./p' ~/sec01b-preflight.after) && echo 'FINGERPRINTS IDENTICAL'; diff <(sed -n '/^== 10\./,$p' ~/sec01b-preflight.baseline) <(sed -n '/^== 10\./,$p' ~/sec01b-preflight.after) && echo 'EFFECTIVE RIGHTS IDENTICAL'
   ```

2. In the browser, read only: an Office account, the Administrator and a Lohn account each sign in, and open the
   dashboard and one applicant. Do not change applicant data to test.
3. Watch the application journal for 30 minutes and again after a working day. Expect no hit:

   ```bash
   sudo journalctl -q -u powerpeople-onboarding.service --since "-30 min" --no-pager | awk '/42501|PGRST202/{n++} END{print "permission_errors=" n+0}'
   ```

Order with other releases: this migration and a migration that only adds a function owned by `postgres` (for example the
BRANCH-02 function `zvoove_invitation_list_claimable`, PR 194) can be applied in either order. Section 9's function count
and fingerprint then differ by exactly that function between the baseline and the final run, whichever came first; compare
the two runs of one sitting, not an older file.

## Recovery

- A failed apply changes nothing.
- All application calls use `service_role` (unchanged). Only the staff sign-in reads use the user's own token. If an
  Office, Administrator or Lohn sign-in fails after the step, grant back exactly what the application reads:

  ```sql
  grant select (id, full_name, branch, role) on public.office_users to authenticated;
  grant select (id, full_name, branch) on public.lohn_users to authenticated;
  ```

- If a database function fails with `42501` after the step, grant `execute` on that one function to the role that
  needs it (`service_role` for an application call, `postgres` for a definer body) and send me the journal line:
  `grant execute on function public.<name>(<arguments>) to service_role;`.
- Do not restore broad grants as a rollback. The old state is in `schema.sql` of the backup for reference only.
- After a database restore or an image upgrade, run the preflight again: a restore can bring the old privileges back.

## B2 (optional, separate decision): defaults of `supabase_admin`

The migration cannot change the default privileges of `supabase_admin`. Objects that role creates in `public` from now
on (for example through a Studio session that connects as that role: unverified) would again carry browser privileges.
Schema `public` only; defaults for other schemas belong to Supabase's own services. If preflight section 8 shows such
defaults for `supabase_admin` in `public`, and none for it in `<all schemas>`, and no application object relies on them,
run as `supabase_admin`:

```bash
cd /home/cedric/powerpeople-onboarding && git show origin/main:docs/sec-01b/owner-b2-supabase-admin-defaults.sql | docker exec -i supabase-db psql -U supabase_admin -d postgres -X -1 -v ON_ERROR_STOP=1
```

Existing objects are not touched. An image upgrade can reset it: check section 8 after upgrades.

## Not covered

- Schemas other than `public` (`storage`, `auth`, extensions): not part of this change.
- `service_role` keeps its broad table grants and defaults in production. No application need was found; separate decision.
- PostgreSQL grants `EXECUTE` on a new function to `PUBLIC` by a built-in default that a per-schema statement cannot
  remove. Every migration keeps its explicit `revoke`; `tests/integration/database/browser-privileges.test.ts` fails when
  one does not.
- The Supabase service roles (auth, storage, dashboard, ...) may lose `EXECUTE` on application functions that they held
  only through PUBLIC. They work in their own schemas and do not call application functions.
- Whether the removed privileges were ever used is not established.
