# Einreichungsnachweis recovery job - production install

The receipt PDF is generated right after an applicant's submission. This timer is the durable
recovery: it generates receipts that are missing, failed (within 5 automatic attempts, with
exponential backoff) or interrupted. Office can also retry a single receipt from the applicant
page.

It only processes submissions created after the explicit rollout activation (`activate_receipt_rollout()`, see `docs/submission-receipt.md` section "Deployment: exact order"); until then it finds nothing due. Historical ones need a separate authorization.

It does not touch the retired Zvoove scheduler or the active Zvoove discovery timer.

Install only after the deploying change has gone through PR / CI / merge, the migration
`20261029090000_submission_receipts.sql` and `20261030090000_receipt_rollout_erasure_history.sql` have been applied to the production database, and the
application itself has been deployed and restarted.

## One-time setup

1. Add a secret to the application's env file (same value the route compares against):

   ```bash
   echo "SUBMISSION_RECEIPT_CRON_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
   sudo systemctl restart powerpeople-onboarding.service
   ```

2. Install and enable the units:

   ```bash
   sudo cp deploy/systemd/powerpeople-submission-receipts.service /etc/systemd/system/
   sudo cp deploy/systemd/powerpeople-submission-receipts.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now powerpeople-submission-receipts.timer
   ```

## Verifying

```bash
systemctl list-timers powerpeople-submission-receipts.timer
sudo systemctl start powerpeople-submission-receipts.service
journalctl -u powerpeople-submission-receipts.service -n 50 --no-pager
```

The route answers `{ "due": n, "finalized": n, "failed": n, "skipped": n }` and never logs
applicant data.
