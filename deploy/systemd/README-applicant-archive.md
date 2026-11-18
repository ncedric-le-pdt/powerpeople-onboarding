# Automatic applicant archive - production install

Applicants are archived 10 calendar days (Europe/Berlin date) after their latest successful direct
zvoove export. Archiving only hides the applicant from the active Office views; nothing is deleted.
Office can restore an applicant from the Archiv page. A restored applicant is not archived again
until 10 calendar days after the restore.

The job never archives an applicant with a pending or uncertain export, and every archive and
restore is recorded in `applicant_archive_events`.

Prerequisite: migration `20261110090000_applicant_auto_archive.sql` (and the archive migration it
builds on) applied to the production database, and the application deployed and restarted.

## The job is OFF by default

Until the setting below is switched on, every run only **evaluates**: it counts what it would
archive and archives nothing. Each run is recorded in `applicant_lifecycle_job_runs`.

Review the evaluation first:

```sql
select started_at, mode, evaluated, archived, skipped_in_flight, skipped_other, failed
from public.applicant_lifecycle_job_runs where job = 'auto_archive' order by started_at desc limit 10;
```

Enable only after that review and explicit approval (database owner only; no API role can write it):

```sql
update public.applicant_lifecycle_settings set value = 'true', updated_at = now() where key = 'auto_archive_enabled';
```

Switch it off again by setting the value back to `'false'`. The interval is `export_archive_days` in
the same table (default 10).

## One-time setup

1. Add a secret to the application's env file (same value the route compares against):

   ```bash
   echo "APPLICANT_ARCHIVE_CRON_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
   sudo systemctl restart powerpeople-onboarding.service
   ```

2. Install and enable the units:

   ```bash
   sudo cp deploy/systemd/powerpeople-applicant-archive.service /etc/systemd/system/
   sudo cp deploy/systemd/powerpeople-applicant-archive.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now powerpeople-applicant-archive.timer
   ```

## Verifying

```bash
systemctl list-timers powerpeople-applicant-archive.timer
sudo systemctl start powerpeople-applicant-archive.service
journalctl -u powerpeople-applicant-archive.service -n 50 --no-pager
```

The route answers `{ "mode", "evaluated", "archived", "skippedInFlight", "skippedOther", "failed" }`
(counts only; never applicant data).
