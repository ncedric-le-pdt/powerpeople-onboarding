# Document reminder job — production install

Installs the systemd timer that triggers the automatic
document-reminder job (schedule v2: one email 1 day after submission,
then one Infektionsschutz-only email 5 days after the first) by calling the app's own internal route over the
loopback interface. See `powerpeople-document-reminders.service` and
`powerpeople-document-reminders.timer` for what each unit actually does.

Do not install this until the deploying change has gone through the
normal PR / CI / merge / post-merge-CI sequence and the application code
itself has already been deployed (`git pull`, `npm ci`, `npm run build`,
`sudo systemctl restart powerpeople-onboarding.service`) — these timer
units call a route that only exists once that deploy has happened.

## One-time setup

1. Add the shared secret to the application's own env file (the exact
   same value the route in `app/api/internal/document-reminders/run/route.ts`
   compares against):

   ```bash
   echo 'DOCUMENT_REMINDER_CRON_SECRET=<a long random value>' | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
   ```

   Generate the value with `openssl rand -hex 32` (or similar) — it is
   never entered by hand into the browser or committed anywhere.

2. Restart the application so it picks up the new env var:

   ```bash
   sudo systemctl restart powerpeople-onboarding.service
   ```

3. Install the two unit files:

   ```bash
   sudo cp deploy/systemd/powerpeople-document-reminders.service /etc/systemd/system/
   sudo cp deploy/systemd/powerpeople-document-reminders.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

4. Enable and start the timer (the `.service` itself is never enabled
   directly — it only runs when the timer fires):

   ```bash
   sudo systemctl enable --now powerpeople-document-reminders.timer
   ```

## Verifying it's working

```bash
# Timer is scheduled and shows the next/last fire time:
systemctl list-timers powerpeople-document-reminders.timer

# Trigger one run immediately, without waiting for the schedule:
sudo systemctl start powerpeople-document-reminders.service

# Check the last run's outcome:
systemctl status powerpeople-document-reminders.service
journalctl -u powerpeople-document-reminders.service -n 50 --no-pager
```

**Operational invariant:** after enabling or restarting this timer,
`systemctl list-timers` must show a real `NEXT` execution time. A `NEXT`
of `-`, a `Trigger` of `n/a`, or an infinite next-elapse means the
activation failed and must be investigated before considering the
automation live — do not assume it will start working on its own.

This job uses `OnCalendar=` rather than a boot- or last-run-relative
schedule specifically so that enabling or restarting it on a
long-running host never depends on the machine's boot age.

A successful run's log shows the JSON summary
(`{"candidateCount":...,"sentCount":...,"skippedNoMissingDocumentsCount":...,"failedCount":...}`)
from `runAutomaticReminders()`. A non-zero exit / failed unit status
means curl's `--fail` caught a non-2xx response (wrong secret, app not
running, or a 5xx from the route itself) — check
`journalctl -u powerpeople-onboarding.service` for the application's own
side of that request.

## Updating the unit files later

Whenever `powerpeople-document-reminders.service` or `.timer` changes in
the repository, re-copy and reload:

```bash
sudo cp deploy/systemd/powerpeople-document-reminders.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-document-reminders.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart powerpeople-document-reminders.timer
```

## Removing it

```bash
sudo systemctl disable --now powerpeople-document-reminders.timer
sudo rm /etc/systemd/system/powerpeople-document-reminders.service
sudo rm /etc/systemd/system/powerpeople-document-reminders.timer
sudo systemctl daemon-reload
```
