# Zvoove onboarding cycle job (changelog-based sweep)

> **Current status note (Tickets 2–5):** this timer has since been
> installed and enabled in production — the prerequisites below were
> satisfied and it is the currently-active discovery mechanism. It is
> being superseded by the candidate-list-based
> `powerpeople-zvoove-discovery.timer` (see
> `README-zvoove-discovery.md`), which is deliberately never run enabled
> at the same time as this one — see that README's "Cutover sequence"
> for the exact disable/enable order and rollback. This unit's own
> implementation is kept fully intact as the rollback path; nothing
> below is deleted or changed by that ticket.

`powerpeople-zvoove-onboarding.service` and `powerpeople-zvoove-onboarding.timer`
in this directory were originally INERT repository artifacts (Ticket
T8A), gated on the prerequisites below before first production
installation:

1. Ticket T8B (candidate-detail 404 bounded-retry policy) is complete and
   reviewed. Without it, a candidate that becomes permanently unretrievable
   from Zvoove is retried on every cycle indefinitely.
2. The changelog `lastEditDate` / production activation-boundary (T0)
   investigation is complete, and a safe T0 enforcement mechanism is
   implemented and reviewed. Until then, enabling this timer risks
   discovering, importing, and automatically emailing an onboarding
   invitation to a Bewerber who existed before this integration went live.
3. Production T0 has been explicitly, deliberately chosen by the team —
   never inferred from "whenever someone happened to run the install
   steps below."
4. `zvoove_inbound_activate_polling` has been called exactly once against
   production, deliberately, with T0 already decided. This is a manual,
   reviewed step performed directly against the database — it is never
   performed by this timer, this service, or any code in this repository.
5. The onboarding cycle has been triggered manually at least once in
   production — `sudo systemctl start powerpeople-zvoove-onboarding.service`,
   never via the timer — and its JSON summary has been inspected and
   confirmed correct (no unexpected candidates discovered/imported/invited).
6. Only after step 5 succeeds may the timer itself be enabled.

## What these artifacts do, once (eventually) installed

The service triggers the app's own internal route
(`app/api/internal/zvoove-onboarding/run/route.ts`) over the loopback
interface, authenticated with a dedicated `ZVOOVE_ONBOARDING_CRON_SECRET`
— never the document-reminder job's own secret (see the sibling
`README.md` in this directory for that unrelated job). The timer requests
a new run roughly every 5 minutes.

**Network reachability**: this route is intended to be called only via
127.0.0.1, by this VM's own timer. Whether the production nginx
configuration additionally blocks external access to this specific path
could not be confirmed from this repository — only a Storage-proxy nginx
snippet is committed here (`deploy/nginx/supabase-storage-proxy.conf`),
and its own comment describes the real, uncommitted production server
block as proxying via a generic `location /` to this Next.js app, with
no documented exclusion for internal-only API paths. Do not assume this
route is network-isolated from the public internet on that basis alone.
The bearer-secret check inside the route is therefore the primary,
mandatory protection — not merely defense-in-depth on top of an assumed
network boundary — and remains required regardless of how nginx is
eventually confirmed to be configured.

**Overlap safety**: comes entirely from the existing Zvoove ingestion
lease and per-candidate/per-invitation claim fencing already built into
T4/T5/T6 (proven safe under genuine concurrent execution by their own
existing tests) — never from this timer's own scheduling mechanism or
from curl's `--max-time`, neither of which bounds or prevents
overlapping execution on the server side. See the T8 architecture
report for the full reasoning.

## Installation (do not run until every item above is satisfied)

1. Add the shared secret:

   ```bash
   echo 'ZVOOVE_ONBOARDING_CRON_SECRET=<a long random value>' | sudo tee -a /home/cedric/powerpeople-onboarding/.env.local
   ```

   Generate the value with `openssl rand -hex 32` (or similar) — it is
   never entered by hand into the browser or committed anywhere, and
   must never be the same value as `DOCUMENT_REMINDER_CRON_SECRET`.

2. Restart the application so it picks up the new env var:

   ```bash
   sudo systemctl restart powerpeople-onboarding.service
   ```

3. Install the two unit files:

   ```bash
   sudo cp deploy/systemd/powerpeople-zvoove-onboarding.service /etc/systemd/system/
   sudo cp deploy/systemd/powerpeople-zvoove-onboarding.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

4. Trigger one run manually FIRST — never enable the timer before this:

   ```bash
   sudo systemctl start powerpeople-zvoove-onboarding.service
   journalctl -u powerpeople-zvoove-onboarding.service -n 50 --no-pager
   ```

   Confirm the JSON summary shows exactly the expected candidates
   (ideally none, if T0 was just activated) before proceeding.

5. Only then, enable the recurring timer:

   ```bash
   sudo systemctl enable --now powerpeople-zvoove-onboarding.timer
   ```

## Verifying it's working (once enabled)

```bash
# Timer is scheduled and shows the next/last fire time:
systemctl list-timers powerpeople-zvoove-onboarding.timer

# Trigger one run immediately, without waiting for the schedule:
sudo systemctl start powerpeople-zvoove-onboarding.service

# Check the last run's outcome:
systemctl status powerpeople-zvoove-onboarding.service
journalctl -u powerpeople-zvoove-onboarding.service -n 50 --no-pager
```

**Operational invariant:** after enabling or restarting this timer,
`systemctl list-timers` must show a real `NEXT` execution time. A `NEXT`
of `-`, a `Trigger` of `n/a`, or an infinite next-elapse means the
activation failed and must be investigated before considering the
automation live — do not assume it will start working on its own.

This job uses `OnCalendar=` rather than a boot- or last-run-relative
schedule specifically so that enabling or restarting it on a
long-running host never depends on the machine's boot age.

A successful run's log shows the JSON `ZvooveOnboardingCycleSummary` from
`runZvooveOnboardingCycle()`. A non-zero exit / failed unit status means
curl's `--fail` caught a non-2xx response — this includes a genuine
missing-configuration condition (`503`) that the route itself detects,
not only a wrong secret or the app being down. Check
`journalctl -u powerpeople-onboarding.service` for the application's own
side of that request — that is a *different* journal stream than this
trigger unit's own.

## Updating the unit files later

Whenever `powerpeople-zvoove-onboarding.service` or `.timer` changes in
the repository, re-copy and reload:

```bash
sudo cp deploy/systemd/powerpeople-zvoove-onboarding.service /etc/systemd/system/
sudo cp deploy/systemd/powerpeople-zvoove-onboarding.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart powerpeople-zvoove-onboarding.timer
```

## Removing it

```bash
sudo systemctl disable --now powerpeople-zvoove-onboarding.timer
sudo rm /etc/systemd/system/powerpeople-zvoove-onboarding.service
sudo rm /etc/systemd/system/powerpeople-zvoove-onboarding.timer
sudo systemctl daemon-reload
```
