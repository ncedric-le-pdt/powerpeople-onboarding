# Belehrungsnachweis -> zvoove Personalakte upload (BEL-P9): scheduler

**Do not install before the activation runbook in `docs/belehrungen-pe-export.md` has been worked through.**
Merging and deploying changes nothing: the route answers `{"enabled":false}` until
`BELEHRUNGEN_PE_EXPORT_ENABLED=true`, and even then uploads nothing without the audited cutoff and destination.

```bash
# secrets (two different values; the operator secret is only for the policy tool)
echo "BELEHRUNGEN_PE_CRON_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
echo "BELEHRUNGEN_PE_OPERATOR_SECRET=$(openssl rand -hex 32)" | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
sudo systemctl restart powerpeople-onboarding.service

sudo cp deploy/systemd/powerpeople-belehrung-pe-export.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-belehrung-pe-export.timer /etc/systemd/system/
sudo systemctl daemon-reload
# only when the runbook says so:
sudo systemctl enable --now powerpeople-belehrung-pe-export.timer
```

Stop it again: `sudo systemctl disable --now powerpeople-belehrung-pe-export.timer`, or remove
`BELEHRUNGEN_PE_EXPORT_ENABLED` from `.env.local` and restart the app (the job then reads and sends nothing).
