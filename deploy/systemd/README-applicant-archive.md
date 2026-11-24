# Automatic applicant archive - production install

Applicants are archived automatically when (1) their latest successful direct zvoove export still covers their
current data and (2) there has been no Office activity for 5 calendar days after the later of that export and
their last Office activity (Europe/Berlin date). Unresolved Office work no longer blocks archiving: the open issue stays in Aktualisierung while the applicant is stored in Archiv (see `docs/applicant-lifecycle-v2.md`). After the archive run the same timer call routes applicants past 35 days of inactivity to Aufbewahrung or Löschprüfung; that step only evaluates until `lifecycle_routing_enabled` is switched on. Archiving only hides the
applicant from the active Office views; nothing is deleted. Office can restore an applicant from the Archiv page;
a restore counts as Office activity, so a restored applicant is not archived again until 5 calendar days after it.
See `docs/package-1-office-lifecycle.md` for the full rules.

The job never archives an applicant with a pending or uncertain export, and every archive and
restore is recorded in `applicant_archive_events`.

Prerequisite: migrations `20261120120000_applicant_auto_archive.sql` and `20261121090000_office_activity_archive_lifecycle.sql` (and the archive migration they
build on) applied to the production database, and the application deployed and restarted.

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

Switch it off again by setting the value back to `'false'`. The inactivity window is `office_inactivity_archive_days` in
the same table (default 5). The older `export_archive_days` key is no longer read; editing it has no effect.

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
