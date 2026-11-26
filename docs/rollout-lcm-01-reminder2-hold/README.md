# LCM-01 standalone correction: Reminder 2 archive protection

Migration `supabase/migrations/20261130000000_reminder2_archive_hold.sql`. **Merging and deploying need separate approval.** Database only: no application build or restart, no setting, timer or environment change.

## What changes

| Object | Change |
|---|---|
| `internal_applicant_reminder2_hold_until(uuid)` | new, not executable by any application role |
| `internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[])` | one added condition: the hold has ended |
| `claim_automatic_document_reminder(uuid, text, text, text[])` | a new Reminder 2 attempt waits 12 hours after a failed one to the same address |

Hold, for a submitted applicant with a sent schedule 2 Reminder 1, an outstanding Infektionsschutz requirement, no suppression or outcome and no restore since Reminder 1:

| Reminder 2 | Held until |
|---|---|
| not sent (none or only failed) | Reminder 1 sent + 7 days |
| claimed (sending or unresolved) | claim + 3 days |
| sent | sent + 3 days |
| any | never after submission + 21 days |

Archiving happens at the first archive run after both the unchanged five-day rule and the hold.

## Known limits

- The 12 hour wait bounds retries to one per 12 hours until the reminder window ends (Reminder 1 + 19 days). The five-attempt limit comes with the later retry work. Reminder 1 retries are unchanged.
- If Reminder 2 is sent more than 18 days after submission, the 21 day cap can end the hold before its 3 day link expires. The link stays redeemable after archiving in the current application; blocking it is later work, which must stop such a send first.
- Restore still lets today's reminder job offer Reminder 2 again.
- A claim older than 30 minutes can still be turned into `failed` by a direct claim call. The job does not make that call.
- No hold for Reminder 1 or staff requests.

## Order relative to ADM-01 (out of order on purpose)

`20261130000000` is planned to reach production **before** the earlier-numbered `20261129090000` (ADM-01, PR 187). Migrations are applied by hand, one file at a time.

- Checked against ADM-01 head `380d3bb` on 2026-11-26: it redefines none of the objects here (it calls `internal_requirement_manually_closed`, which this migration also calls and does not change). Applying hold then ADM-01 and applying in filename order gave identical `public` schema dumps, grants included.
- Recheck against ADM-01's final head before merging either PR. Any new commit there voids this result.
- When ADM-01 is deployed afterwards, apply only `20261129090000`. Do not re-apply this migration, and do not use a tool that applies "all pending" migrations by version order; if a migration ledger is ever used, an older pending version must be named explicitly.
- ADM-01's checks must then expect `internal_applicant_reminder2_hold_until` and the two changed fingerprints below.
- A fresh database applies both in filename order.
- Rolling back this migration is independent of ADM-01 and must not touch ADM-01 objects.

## Deploy (owner, after approval and green CI)

Do not apply while the 03:30 archive run is executing. To protect the 30 November run, apply before 30 November 03:30 UTC. Confirm the next run time with `systemctl list-timers 'powerpeople-applicant-archive*'`.

Run from a checkout of the merged commit on the server. The production checkout does not contain these files before it is updated to that commit; no build or restart is needed for this release.

1. Preflight, read only. It must end with `PREFLIGHT OK`.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 < docs/rollout-lcm-01-reminder2-hold/preflight.sql
```

2. Backup, as for earlier releases (`~/backups/pp-before-<tag>-<UTC>/` with checksum).

3. Apply in one transaction.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < supabase/migrations/20261130000000_reminder2_archive_hold.sql
```

4. Verify, read only.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 < docs/rollout-lcm-01-reminder2-hold/verify.sql
```

Expected properties (all owner `postgres`, security definer, `search_path=""`):

| Function | Fingerprint | Privileges |
|---|---|---|
| `claim_automatic_document_reminder` | `c3042560db8eba61250e5b4006ae9601` | `{postgres=X/postgres,service_role=X/postgres}` |
| `internal_applicant_reminder2_hold_until` | `d91f07bfd9b93e573cc1513b108e2235` | `{postgres=X/postgres}` |
| `internal_applicants_due_for_auto_archive` | `e19b146fe09023cb90bea8020cbfd65a` | `{postgres=X/postgres}` |

Settings must be unchanged. In block 3, applicants still inside their window appear with a hold end.

5. After the next archive run, check that held applicants were not archived, and after their due time that Reminder 2 rows exist.

## Rollback

Never run automatically; only on the owner's decision. `rollback.sql` restores the previous two definitions and drops the new function; it changes no data.

**Effect:**

- All Reminder 2 holds are released at once.
- Failed Reminder 2 attempts become eligible every 15 minutes again.
- Applicants who were protected and whose five days have passed may be archived at the next daily run, and then get no Reminder 2.

Run block 3 of `verify.sql` first to see who is affected.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 < docs/rollout-lcm-01-reminder2-hold/rollback.sql
```

Afterwards `preflight.sql` must print `PREFLIGHT OK` again.
