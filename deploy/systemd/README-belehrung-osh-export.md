# Belehrungen OSH export job - production install (NOT part of any automatic deployment)

The job writes each submitted Belehrung's pass date and renewal date to the zvoove employee's OSH records
(`POST /temp-staffing-de/v1/employees/{id}/osh`). It does nothing unless **all** of these hold:

1. `BELEHRUNGEN_OSH_EXPORT_ENABLED=true` in the application's environment (off when unset)
2. an **approved** mapping exists for the training (see `docs/belehrungen-osh.md`; the table is empty by default)
3. the employee is an employee in zvoove (a candidate waits)

Installing the timer does not enable writes: with (1) unset the route answers `{"enabled":false}`.

## Install (after the PR is merged, the migrations are applied and the app is deployed and restarted)

```bash
echo "BELEHRUNGEN_OSH_CRON_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
sudo systemctl restart powerpeople-onboarding.service
sudo cp deploy/systemd/powerpeople-belehrung-osh-export.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-belehrung-osh-export.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now powerpeople-belehrung-osh-export.timer
```

## Change the interval of an installed timer (15 -> 10 minutes)

Only after the change is merged and deployed. The unit files in the repository are the source of truth; copy
them over the installed ones and reload (no restart of the app, no change of the gate, no second timer):

```bash
sudo cp deploy/systemd/powerpeople-belehrung-osh-export.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-belehrung-osh-export.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart powerpeople-belehrung-osh-export.timer
systemctl list-timers powerpeople-belehrung-osh-export.timer   # NEXT within 10 minutes
```

Roll back by restoring the previous `OnCalendar=*:0/15` line and repeating the last three commands.

## Verify

```bash
systemctl list-timers powerpeople-belehrung-osh-export.timer
sudo systemctl start powerpeople-belehrung-osh-export.service
journalctl -u powerpeople-belehrung-osh-export.service -n 20 --no-pager   # expect {"enabled":false}
```

## Stop

`sudo systemctl disable --now powerpeople-belehrung-osh-export.timer`, or unset `BELEHRUNGEN_OSH_EXPORT_ENABLED`
(takes effect on the next run without a deploy, after a service restart picks up the environment).

This timer calls zvoove but is not a discovery scheduler: it is deliberately separate from
`powerpeople-zvoove-discovery.timer`, which stays the only timer that reads zvoove changes.
