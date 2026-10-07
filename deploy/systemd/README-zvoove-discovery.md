# Zvoove discovery — production install and operation

`powerpeople-zvoove-discovery.timer` is the **only** Zvoove scheduler. It
triggers the discovery cycle every 10 seconds by calling the app's own
internal route over the loopback interface. See
`powerpeople-zvoove-discovery.service` and
`powerpeople-zvoove-discovery.timer` for what each unit actually does.

The former changelog-based onboarding timer, service, internal route and
cycle were **retired** and removed from this repository. No second Zvoove
timer may exist: two schedulers importing the same candidates is what
caused the 2026-10-07 incident (backlog candidates Office had already
handled by hand were imported and invited).

## How discovery decides what is safe to onboard automatically

Zvoove exposes no authoritative "Office already handled this candidate"
signal, so PowerPeople only auto-onboards a candidate it can prove it saw
arrive while discovery was running without interruption. The decision is
taken in the database (`zvoove_discovery_begin_sweep`), never from process
memory or from the app restarting:

- **healthy** – the previous sweep succeeded no more than 5 minutes
  (`zvoove_discovery_state.max_continuity_gap`) before this one started.
  A candidate first recorded now is *fresh*: it is imported and invited
  automatically, with no Office action.
- **gap** or **bootstrap** (no successful sweep ever recorded, e.g. right
  after this feature is deployed or after the timer was off for a while) –
  candidates first seen now are **uncertain**. They are stored as
  `awaiting_release` and nothing is imported or emailed until Office
  decides in *Einladungen*:
  - **Freigeben** – the normal import and invitation run.
  - **Nicht erforderlich** – terminal; no applicant, no invitation, never
    re-discovered.
- A sweep only counts as successful when the Zvoove list call, the
  database lookups and the recording of every unknown listed candidate all
  succeeded. A Zvoove or database failure never advances the watermark.
- After a gap the list window reaches back to the day before the last
  successful sweep (at most 30 days), so candidates created while discovery
  was offline are still listed and therefore staged — never silently missed
  and never auto-invited.
- Not-yet-imported rows that waited across a gap are staged too.

Safe operational facts:

- Pausing the timer for maintenance is fine. The first sweep afterwards
  stages whatever appeared meanwhile.
- Restarting the app or the timer does not reset continuity (it lives in
  `zvoove_discovery_state`).
- `zvoove_discovery_sweeps` keeps the last 3 days of sweeps (start,
  continuity, outcome, safe failure code, counts) for diagnostics.

## One-time setup (new host / disaster recovery)

1. Add the shared secret (never the same value as
   `DOCUMENT_REMINDER_CRON_SECRET`):

   ```bash
   echo 'ZVOOVE_DISCOVERY_CRON_SECRET=<a long random value>' | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
   ```

2. Restart the application so it picks up the new env var:

   ```bash
   sudo systemctl restart powerpeople-onboarding.service
   ```

3. Install the two unit files:

   ```bash
   sudo cp deploy/systemd/powerpeople-zvoove-discovery.service /etc/systemd/system/
   sudo cp deploy/systemd/powerpeople-zvoove-discovery.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

4. Enable the recurring timer:

   ```bash
   sudo systemctl enable --now powerpeople-zvoove-discovery.timer
   ```

   The very first sweep is a *bootstrap* sweep: anything it finds that is
   not already known is staged for Office review rather than invited.

## Retired legacy units on an existing host

An existing production host may still carry the retired units. They are
not part of this repository any more and must not be enabled. After the
deployment that removes the legacy route (a stray start would only get an
HTTP 404 and fail), clean the host up:

```bash
sudo systemctl disable --now powerpeople-zvoove-onboarding.timer
sudo systemctl stop powerpeople-zvoove-onboarding.service
sudo rm -f /etc/systemd/system/powerpeople-zvoove-onboarding.timer /etc/systemd/system/powerpeople-zvoove-onboarding.service
sudo systemctl daemon-reload
```

`ZVOOVE_ONBOARDING_CRON_SECRET` in `.env.local` is no longer read and may
be removed.

Verify at any time, read-only (exits non-zero if a legacy unit exists or is
enabled, or if the discovery timer is not the only Zvoove timer):

```bash
deploy/systemd/verify-zvoove-timers.sh
```

## Verifying it's working

```bash
systemctl list-timers powerpeople-zvoove-discovery.timer
systemctl status powerpeople-zvoove-discovery.service
sudo journalctl -u powerpeople-zvoove-discovery.service --since "-10min" --no-pager | tail -30
```

**Operational invariant:** after enabling or restarting this timer,
`systemctl list-timers` must show a real `NEXT` execution time. A `NEXT`
of `-`, a `Trigger` of `n/a`, or an infinite next-elapse means the
activation failed and must be investigated.

The cycle's JSON summary reports `continuity` (`healthy` / `gap` /
`bootstrap`), `continuityAdvanced`, `stagedCount`, `processedCount` and
the per-candidate `outcomes`. A non-zero exit / failed unit status means
curl's `--fail` caught a non-2xx response: `503` for missing configuration
or a Zvoove/database prerequisite failure, `500` for an unexpected error.

## Updating the unit files later

```bash
sudo cp deploy/systemd/powerpeople-zvoove-discovery.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-zvoove-discovery.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart powerpeople-zvoove-discovery.timer
```

## Pausing / removing it

```bash
sudo systemctl disable --now powerpeople-zvoove-discovery.timer
```

Removing the unit files entirely stops all automatic Zvoove import.
