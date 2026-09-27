# Zvoove candidate-list discovery sweep — production install

Installs the systemd timer that triggers the fast (10-second) Zvoove
candidate-list discovery sweep by calling the app's own internal route
over the loopback interface. See `powerpeople-zvoove-discovery.service`
and `powerpeople-zvoove-discovery.timer` for what each unit actually
does.

## Current production status

`powerpeople-zvoove-discovery.timer` is the production discovery
architecture — cutover from the legacy `powerpeople-zvoove-onboarding.timer`
is complete (see "Cutover sequence" below). The legacy onboarding timer
must remain disabled, kept only as the rollback path (see "Rollback"
below).

This timer may itself be intentionally stopped/disabled for controlled
maintenance or UAT (e.g. to pause automatic candidate import) and
re-enabled afterward — that is expected operational use, not a
regression. Check `systemctl is-enabled`/`is-active` for its current
state rather than assuming from this document.

The "Cutover sequence" and "One-time setup" sections below are kept as
the runbook for re-provisioning this timer on a new host or for
disaster recovery — they are no longer pending work.

**This replaces `powerpeople-zvoove-onboarding.timer` (the changelog-
based sweep) for new-candidate discovery — the two are deliberately
never run enabled at the same time.** The changelog timer's own
ingestion/processing code is intentionally left completely intact as
the rollback path (see "Cutover sequence" below) — nothing about it is
deleted or modified by this ticket. Its own README documents its
current production status.

Why not run both concurrently: the changelog sweep's own processing
pass claims any `discovered`/`processing_failed`/`import_failed` row it
finds, using the *legacy* Personalnummer resolver
(`externalPayrollEmployeeNumber`). A candidate newly discovered by this
sweep is written with the same status, so if both timers were active,
the changelog pass could win the claim race and resolve it with the
wrong Personalnummer source — safely (no data corruption, no duplicate
applicant — claim fencing prevents that), but incorrectly blocked in
`personalnummer_unresolved` pending a manual fix. Running exactly one
of the two sweeps enabled at a time removes this race entirely.

## Cutover sequence (controlled production activation)

**Completed in production** — retained as the runbook for a future
re-provisioning or disaster-recovery rebuild, not as an open step.

Do this in order, never skipping a step, and never enabling both timers
at once:

**A.** Deploy the application code and run the pending migrations
(`applicants.phone` nullable, `email_missing` status, the new
lease-free discover RPC, the Personalnummer-provenance column from
Ticket 1).

**B.** Install this timer and its service file, **disabled** (steps 1–3
of "One-time setup" below) — do not enable yet.

**C.** Verify application health (`/start`, `/office/login`, the main
`powerpeople-onboarding.service` active).

**D.** Verify real `GET /v1/candidates` read-only behavior directly
(the same kind of read-only check already used earlier in this
project) — confirm it returns the expected shape for the mapped
office(s).

**E.** Verify the new internal route/configuration: confirm
`ZVOOVE_DISCOVERY_CRON_SECRET` is set and the app picked it up (restart
already covered in step B), without invoking the route itself yet.

**F.** Verify the new timer/service files are correctly installed and
that `systemctl list-timers` would show a real future `NEXT` once
enabled (inspect the unit, don't enable yet) — see the "Operational
invariant" below.

**G.** Only now, **disable and stop the old timer**:

```bash
sudo systemctl disable --now powerpeople-zvoove-onboarding.timer
```

**H.** **Enable and start the new timer** (step 5 of "One-time setup"
below).

**I.** Observe multiple successful 10-second cycles (`journalctl -u
powerpeople-zvoove-discovery.service`) before considering it live.

**J.** Perform the controlled pre-office verification (a real, known
test transfer, read-only checks of discovery/import/invitation —
mirroring the T-REMINDER-style controlled verification already used
elsewhere in this project) before the actual office/boss test.

**K.** If the new path fails at any point after G:

```bash
sudo systemctl disable --now powerpeople-zvoove-discovery.timer
sudo systemctl enable --now powerpeople-zvoove-onboarding.timer
```

The old implementation is never deleted specifically so this rollback
is always available as a plain systemd command, not a code change.

## One-time setup

**Completed in production** — retained as the runbook for a future
re-provisioning or disaster-recovery rebuild, not as an open step.

1. Add the shared secret (never the same value as
   `ZVOOVE_ONBOARDING_CRON_SECRET` or `DOCUMENT_REMINDER_CRON_SECRET`):

   ```bash
   echo 'ZVOOVE_DISCOVERY_CRON_SECRET=<a long random value>' | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
   ```

2. Restart the application so it picks up the new env var:

   ```bash
   sudo systemctl restart powerpeople-onboarding.service
   ```

3. Install the two unit files, disabled:

   ```bash
   sudo cp deploy/systemd/powerpeople-zvoove-discovery.service /etc/systemd/system/
   sudo cp deploy/systemd/powerpeople-zvoove-discovery.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

4. Trigger one run manually FIRST — never enable the timer before this:

   ```bash
   sudo systemctl start powerpeople-zvoove-discovery.service
   journalctl -u powerpeople-zvoove-discovery.service -n 50 --no-pager
   ```

   Confirm the JSON summary shows the expected candidate counts (ideally
   `listedCount`/`eligibleCount`/`processedCount` all 0, if nothing is
   currently pending) before proceeding.

5. Only after the old timer has been disabled (cutover step G above),
   enable the recurring timer:

   ```bash
   sudo systemctl enable --now powerpeople-zvoove-discovery.timer
   ```

## Verifying it's working

```bash
systemctl list-timers powerpeople-zvoove-discovery.timer
sudo systemctl start powerpeople-zvoove-discovery.service
systemctl status powerpeople-zvoove-discovery.service
journalctl -u powerpeople-zvoove-discovery.service -n 50 --no-pager
```

**Operational invariant:** after enabling or restarting this timer,
`systemctl list-timers` must show a real `NEXT` execution time. A `NEXT`
of `-`, a `Trigger` of `n/a`, or an infinite next-elapse means the
activation failed and must be investigated before considering the
automation live.

## Rollback

See cutover step K above — disable this timer, re-enable
`powerpeople-zvoove-onboarding.timer`. No code change is required; the
changelog implementation is kept fully intact for exactly this reason.

## Removing it (only after the changelog path is confirmed no longer needed)

```bash
sudo systemctl disable --now powerpeople-zvoove-discovery.timer
sudo rm /etc/systemd/system/powerpeople-zvoove-discovery.service
sudo rm /etc/systemd/system/powerpeople-zvoove-discovery.timer
sudo systemctl daemon-reload
```
