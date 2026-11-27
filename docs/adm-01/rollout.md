# ADM-01 rollout and rollback

Planned procedure. No production step has been executed. The owner runs every production step.

## Compatibility matrix

| State | Office sign-in and normal work | Office "Erledigt" / "Nicht erforderlich" | Administrator | Lohn | Allowed | Verified by |
|---|---|---|---|---|---|---|
| A. Old app, old schema (today) | works | allowed | none | works | baseline | existing suites |
| B. Old app, after M1 | works | buttons visible, **database rejects** | must not be provisioned or active | works | transitional | old-app run (scripted, local) |
| C. New app, old schema | **sign-in fails with an error**, grants nothing | unavailable | unavailable | calls carry no new parameter | **never** | unit tests only; not run as an application against the old schema (`admin-session.test.ts`, `staff-edit/service.test.ts`) |
| D. New app, after M1, no admin | works | hidden and rejected | none | works | transitional | integration, E2E |
| E. New app, after M1, admin provisioned | works | hidden and rejected | works, one selected branch | works | final | integration, E2E (`office-admin.spec.ts`) |
| F. Rollback: admins deactivated, then old app, M1 kept | works | buttons visible, database rejects | denied | works | rollback | `scripts/adm-01/verify-old-app.sh` |

The old-app checks are not part of CI, which has no build of the previous commit. Run them again before release:

```bash
scripts/adm-01/verify-old-app.sh "$(mktemp -d)"
```

Between B and E nobody can resolve a document requirement. Keep that window short. Reminders continue during it; choose a time away from the scheduled reminder run.

## Rollout

1. Run the checks in `production-commands.md`; review. Part A (security) does not depend on this release.
2. Back up the database (part C, C2).
3. Check out the exact merge commit and apply M1 by hand (C3 to C5). There is no migration ledger; do not create one or use `supabase db push`. The LCM-01 migration `20261130000000` and the SEC-01 A migration `20261201090000` are already applied (owner reports, 2026-11-26 and 2026-11-27); apply only M1.
4. Build and restart (C6), later the log check (C7).
5. Smoke test with an existing Office account.
6. Provision the Administrator: `scripts/adm-01/provision-admin.sh` (`provisioning.md`).
7. Verify: admin chooses a branch; both actions work; an Office account sees neither.

## Vercel deployments

Production is the self-hosted Ubuntu server (Docker Supabase, nginx, systemd). Vercel is used for preview builds and checks only; it does not host the production application and a merge does not update the server. The Vercel integration also records a "Production" deployment for `main`; it is not the production system.

- Treat Vercel deployments as untrusted: no functional tests, no applicant data.
- The only question for a release is whether Vercel can reach the production database. Part A2 of `production-commands.md` answers it: the database is isolated if nginx forwards nothing but `/storage/v1/` to the Supabase gateway and the gateway and database ports (8000, 8443, 5432, 6543) listen on loopback only. Otherwise stop and review. File storage is public by design and requires a key or a signed URL. Result of 2026-11-26: `security-notes.md`, section 7.
- The build is `next build`: the repository has no install or build hooks, no `vercel.json`, no scheduled jobs and no migration step.
- Vercel configuration is not changed by this release.

## Rollback to the previous application (default)

1. **Deactivate** every Administrator, as database owner:

   ```sql
   update public.office_users set deactivated_at = now() where role = 'admin' and deactivated_at is null;
   ```

2. Confirm the result is `0`:

   ```sql
   select count(*) from public.office_users where role = 'admin' and deactivated_at is null;
   ```

3. Deploy the previous application and restart: `git checkout --detach b32a5f591fe94b489353af73ffe27e549b2f263b && npm run build`, then restart the service. Dependencies are unchanged.
4. Keep the schema.

**While rolled back the Administrator-only restriction stays active: nobody can use "Erledigt" or "Nicht erforderlich" for documents.** Office users still see the buttons of the old application and get an error. Everything else works.

Roll forward again: deploy the new application, then set `deactivated_at = null` for the account.

No account or audit row is deleted.

### Why deactivation is required

The previous application treats any readable `office_users` row as an Office account and expects a branch. An Administrator has none. Database functions reject a null branch, but one direct query (`loadOwnedOfficeDocumentRow`) compares the applicant's branch with the session's, so a null would match applicants who have no branch yet. M1's own-row policy hides deactivated rows, so the previous application denies the account without any code change. Actor names in histories stay, because those reads bypass row policies.

## Separate option: restore the previous permission model

Only on the owner's explicit decision; it is **not** part of the rollback. It gives every active Office account the two actions again, within its branch, and keeps roles, deactivation, protected Administrator rows and branch checks. Works with either application version.

The script is not present in a checkout of the previous commit, so copy it to the server first, then run:

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < /home/cedric/restore-office-document-actions.sql
```

Re-apply the restriction by re-running the two function definitions from M1 in a new migration. Covered by `office-admin-role.test.ts`, which applies the script in a rolled-back transaction.

A removal of M1 itself (columns, constraints, signatures) is not provided: it would require deleting Administrator accounts and history that records the `admin` role.
