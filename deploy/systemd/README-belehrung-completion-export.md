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
