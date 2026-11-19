# Backup and restore check (TASK3 rollout)

Convention already used on the server: a directory `~/backups/pp-before-<change>-<UTC timestamp>/` holding
`full.dump` (custom format) and a `.sha256` file. The database is about 26 MB and the disk has ample room, so a
full dump takes seconds. Nothing below writes to the production database.

## 1. Take the backup

On the server, in the repository checkout (all quiet: no export or reminder running, see G6):

```bash
TS=$(date -u +%Y%m%dT%H%M%SZ); D=~/backups/pp-before-task3-$TS; mkdir -m 700 "$D"
docker exec supabase-db pg_dump -U postgres -Fc postgres > "$D/full.dump"
( cd "$D" && sha256sum full.dump > full.dump.sha256 )
docker exec -i supabase-db psql -U postgres -At < docs/task3-rollout/backup-verify.sql > "$D/source.fingerprint"
```

Not covered by the dump: uploaded files in Supabase Storage (documents). TASK3 never touches storage objects, but
if a file-level snapshot of the storage volume is part of your usual practice, take it too.

## 2. Prove it is usable (without restoring over production)

The check restores into a **throw-away container** that has its own empty database; the production container,
its volume and its ports are never involved.

```bash
sha256sum -c "$D/full.dump.sha256"                                   # 1. file intact
docker exec -i supabase-db pg_restore --list < "$D/full.dump" | wc -l   # 2. TOC readable (non-zero)

IMG=$(docker inspect supabase-db --format '{{.Config.Image}}')        # same image/version as production
docker run -d --name pp-restore-check -e POSTGRES_PASSWORD=restorecheck "$IMG"   # no published ports, no volume
# wait ~30 s: the image restarts PostgreSQL once after initialisation; wait until `select 1` works twice
docker exec -i pp-restore-check pg_restore -U supabase_admin -d postgres --clean --if-exists \
  --no-owner --no-privileges < "$D/full.dump" 2> "$D/restore.err"     # 3. restore (superuser role)
docker exec -i pp-restore-check psql -U supabase_admin -d postgres -At < docs/task3-rollout/backup-verify.sql > "$D/restored.fingerprint"
diff "$D/source.fingerprint" "$D/restored.fingerprint" && echo BACKUP VERIFIED     # 4. identical
docker rm -f pp-restore-check
```

**Go** only if: the checksum is OK, `pg_restore` exits 0 with an empty `restore.err`, and the two fingerprints are
identical (exact row counts of every table in `public`, `auth` and `storage`, plus an md5 of every function body
and table signature). Anything else is a **stop**: do not proceed to the migrations.

Pitfalls found while rehearsing (and in the server's earlier restore logs):

* Restoring as `postgres` fails: that role cannot own the platform schemas (`auth`, `storage`, `realtime`),
  giving hundreds of "permission denied / must be owner" errors. Use `-U supabase_admin` with `-d postgres`.
* `psql -U supabase_admin` needs `-d postgres` (there is no database named after the role).
* The container restarts PostgreSQL once after first start; a restore started too early fails with "database
  system is shutting down". Wait for two successful `select 1`.
* Use the **same image tag as production** (`docker inspect supabase-db`), never a newer one.
* A restore into an already-initialised Supabase database (not the empty throw-away one) fails with "schema auth
  already exists"; that is why the check uses its own container.

## 3. Restoring for real (only with explicit approval)

Never restore over the live database as a first reaction. If data is damaged: stop the application, restore the
verified dump into the throw-away container first, compare, and decide. A restore replaces everything written
after the backup (applications, exports, reminders), so it is a business decision (rollback tree D).

## 4. Rehearsal record (scratch databases only)

2026-11-18, TASK3 (four migrations) applied with seeded rows: dump 1.9 MB, 2,204 TOC entries, restore into a fresh
container with `supabase_admin`: exit 0, zero errors, 2 s; fingerprints identical (442 lines).

2026-11-19, all **five** TASK3 migrations applied, seeded rows (5 applicants, an outcome, an archive with a restore, a
job run, a `partial_success` history): checksum OK, 2,102 TOC entries, restore exit 0 with zero errors, fingerprints
identical (409 lines, including the md5 of `internal_applicant_has_unresolved_partial_export` and the exact row
counts of the TASK3 tables). Not run against production data: no production data was copied off the server.
