# Belehrungsnachweis -> zvoove candidate PE Kontakt: production install

**Shipped gated OFF.** Merging and deploying changes nothing in zvoove: the code queues a ledger row per
finalized completion PDF, but sends nothing until `ZVOOVE_COMPLETION_EXPORT_ENABLED=true` is set.

What it does (candidates only): after a completion PDF is finalized the export starts immediately (no timer
wait). It verifies the identity against the live zvoove record, reads the candidate's files, adopts a
byte-identical copy if one exists, and otherwise attaches the PDF to the candidate's EXISTING PE Kontakt (the
same Kontakt as the Einreichungsnachweis; created only if none exists) through the established candidate
adapter, then reads the file back. A person who is already an employee is never uploaded to: the row is
`blocked_employee` and Office shows it. The timer below is only the safety net.

Prerequisites: migration `20261120160000_belehrung_completion_exports.sql` applied BEFORE the new app build is
deployed; the application restarted after the environment variables below are added.

```bash
echo "BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
sudo systemctl restart powerpeople-onboarding.service
sudo cp deploy/systemd/powerpeople-belehrung-completion-export.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-belehrung-completion-export.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now powerpeople-belehrung-completion-export.timer
```

Activation (a separate, explicit step): add `ZVOOVE_COMPLETION_EXPORT_ENABLED=true` to `.env.local` and restart.
Optional dated backfill of older finalized documents: `ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM=<ISO timestamp>`;
without it only the last two days are swept and older documents are never exported implicitly.
Switch off again: remove the variable (or set anything but `true`) and restart.

Verify:

```bash
systemctl list-timers powerpeople-belehrung-completion-export.timer
sudo systemctl start powerpeople-belehrung-completion-export.service
journalctl -u powerpeople-belehrung-completion-export.service -n 50 --no-pager
```

The route answers counters only (`enabled`, `enqueued`, `staleReleased`, `due`, `exported`, `adopted`,
`blockedEmployee`, `blockedIdentity`, `failed`, `reconciliationRequired`, `deferred`, `skipped`) and never logs
applicant data.

## Rollout checklist (each step is a separate, explicit decision)

1. **Migration first.** Apply `20261120160000_belehrung_completion_exports.sql` (additive: new table and functions only).
2. **Deploy the application with the flag unset.** `ZVOOVE_COMPLETION_EXPORT_ENABLED` must NOT be `true`. Rows are queued, zvoove is never touched.
3. **Invitation jobs timer to 10 minutes** (replace the installed unit; see `README-belehrungen-jobs.md`):
   `systemctl cat powerpeople-belehrungen-jobs.timer | grep OnCalendar` must print `OnCalendar=*:0/10`.
4. **Cron secret:** add `BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET` to `.env.local`, restart `powerpeople-onboarding.service`.
   Without it the route answers 503 and the unit fails.
5. **Install the 5-minute export service and timer** (commands above).
6. **Verify the route and units** while the flag is still off:
   `sudo systemctl start powerpeople-belehrung-completion-export.service`, then
   `journalctl -u powerpeople-belehrung-completion-export.service -n 20 --no-pager` must show `"enabled":false` and all counters 0.
7. **Review the queued backlog before activation** (counts and ages only, no personal data):

   ```sql
   select status, count(*), min(created_at)::date as oldest, max(created_at)::date as newest
     from public.belehrung_completion_exports group by status order by status;
   ```

   Everything queued while the flag was off is exported at activation (people who became employees meanwhile end up
   `blocked_employee`). Documents finalized before the migration are never queued implicitly; an explicit, dated
   `ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM` is a separate decision.
8. **Keep the feature disabled** until it is separately approved. Activation is `ZVOOVE_COMPLETION_EXPORT_ENABLED=true`
   plus an application restart. Rollback is removing the variable and restarting: queued rows are kept.

Applying the steps in another order is not destructive (a missing table only makes the queueing and the Office read log
an error, and the sweep catches documents of the last two days), but this order is the supported one.

## `reconciliation_required`: identify and resolve

A row is `reconciliation_required` when an upload may have reached zvoove but is not proven (timeout or 5xx during the
upload, a read-back that did not confirm the bytes, a worker that died after the upload started, a finalize that could
not be recorded). **Nothing is ever re-sent automatically from this state.** Office shows "Übertragung fehlgeschlagen" with
"Das Ergebnis ist unsicher … es wird nichts erneut gesendet"; there is no Office retry for it.

Identify (counts and technical fields only):

```sql
select id, applicant_id, document_id, last_error_code, attempts, upload_started_at, next_attempt_at, last_attempt_at
  from public.belehrung_completion_exports
 where status = 'reconciliation_required' order by last_attempt_at;
```

What happens by itself: the job re-READS the candidate's files (reconcile mode, up to 6 attempts, with backoff) and
adopts a byte-identical copy (verified by SHA-256) as `exported`. It never uploads in this mode.

If a row stays `reconciliation_required` after the attempts are used up, a person decides, in this order:

1. **Look in zvoove** (candidate -> PE Kontakt -> files) for `Belehrungsnachweis_<date>_<first 8 characters of the SHA-256>.pdf`
   (SHA-256: `select pdf_sha256 from public.belehrung_completion_exports where id = '<id>'`).
2. **The file is there and is the right document:** record it (database owner role; `service_role` cannot write the table):

   ```sql
   update public.belehrung_completion_exports
      set status = 'exported', zvoove_contact_id = <contactId>, zvoove_contact_db_id = <contactDbId>,
          exported_at = now(), last_error_code = null, block_reason = null
    where id = '<id>' and status = 'reconciliation_required';
   ```
3. **Not sure** (more than 25 files so the content check cannot run, the content differs): leave the row as it is. A
   wrongly released row can create a second copy, which cannot be removed again.
4. **The file is definitely not there in any Kontakt of that candidate:** release it for exactly one more automatic try:

   ```sql
   update public.belehrung_completion_exports
      set status = 'failed', attempts = 0, last_error_code = 'released_by_operator', next_attempt_at = now()
    where id = '<id>' and status = 'reconciliation_required';
   ```
   The worker still runs the identity checks and the remote duplicate check before it writes.

Keep a note of who decided and why in the operations log. To let the read-only check run again without releasing anything:
`update public.belehrung_completion_exports set attempts = 0, next_attempt_at = now() where id = '<id>' and status = 'reconciliation_required';`
