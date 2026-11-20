# Belehrungen reminders and annual renewal job - production install

Sends reminder emails for open Belehrungen invitations and creates + sends the next annual
invitation when an employee's renewal is approaching. **Shipped fully gated OFF**: with the
defaults it sends nothing, even once the timer runs.

Gates (all must allow it; each is independent):

1. `BELEHRUNGEN_SEND_MODE=live` and the code constant `BELEHRUNGEN_LIVE_SENDING_UNLOCKED`
   (`lib/belehrungen/config.ts`, currently `true`: open, so the send mode and the database flag decide). `off`: the job does nothing. `preview`: it only
   reports how many items are due.
2. `belehrung_settings.live_sending_enabled` (database; a claim is refused otherwise).
3. `belehrung_settings.automatic_reminders_enabled` (reminders) and
   `belehrung_settings.automatic_renewal_enabled` (renewals). Both default to `false` and have no
   write grant. Renewal automation additionally cannot be enabled while
   `renewal_interval_reviewed_at IS NULL` (database check constraint).

Policy defaults (pending business approval; change in `belehrung_settings`): reminders 3 and 7 days
after the first accepted invitation, at most 2; renewal invitation 30 days before the earliest
stage renewal date. Unknown or failed reminder sends count toward the maximum and are never retried.

Install only after the PR is merged, migration `20261119300000_belehrungen_reminders_renewal.sql` is
applied and the application is deployed.

## One-time setup

```bash
echo "BELEHRUNGEN_JOBS_CRON_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
sudo systemctl restart powerpeople-onboarding.service
sudo cp deploy/systemd/powerpeople-belehrungen-jobs.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-belehrungen-jobs.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now powerpeople-belehrungen-jobs.timer
```

## Verifying

```bash
systemctl list-timers powerpeople-belehrungen-jobs.timer
sudo systemctl start powerpeople-belehrungen-jobs.service
journalctl -u powerpeople-belehrungen-jobs.service -n 50 --no-pager
```

The route answers `{ "mode", "due", "sent", "failed", "unknown", "skipped", "stoppedEarly" }` and
never logs applicant data.

## Changing the interval of an already installed timer (15 -> 10 minutes)

The schedule lives in the unit file installed under `/etc/systemd/system/`, not in the repository and not in an
environment variable: editing `.env.local` or deploying the app changes nothing. After the PR is merged and the
repository on the server is updated:

```bash
sudo cp deploy/systemd/powerpeople-belehrungen-jobs.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart powerpeople-belehrungen-jobs.timer
systemctl cat powerpeople-belehrungen-jobs.timer | grep OnCalendar     # must print OnCalendar=*:0/10
systemctl list-timers powerpeople-belehrungen-jobs.timer               # NEXT must fall on a :00/:10/:20 minute
```

Invitation expiry, reminder cadence (days) and the 12-month renewal interval are database settings and are not
touched by this change. Every send keeps its durable request key and database claim, so a shorter grid cannot
produce a duplicate e-mail.
