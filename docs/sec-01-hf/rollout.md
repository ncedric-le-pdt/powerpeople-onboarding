# SEC-01-HF: Lohn session authorization. Evidence and deployment

Nothing here has been run on production. The owner approves and runs each step.

## The defect

Lohn pages built their data for the user id stored in the session cookie. The browser can edit that copy. With any
staff sign-in and the id of a Lohn user, the dashboard, lists, applicant pages (including bank data), the archive and
archived applicants of that user's branch were readable. Server actions and route handlers used the verified identity.
Affected: `dd4ac97` and earlier releases containing `resolveLohnUser`.

Fix: `resolveLohnUser` is now `verifyLohnSession` reduced to the id (identity from the Auth server, membership and
branch from `lohn_users`), and a cookie whose stored user differs from the token's account is refused as a whole.

Do not try to reproduce this against production or real applicants.

## What changes at deployment

Application build only. No migration, environment variable, package, nginx, timer or database change. Existing
sessions stay signed in. The Zvoove discovery timer stays enabled and active.

## 1. Preserve evidence first

Rotated web server logs are deleted on schedule, and container logs vanish when a container is recreated, so do this
now, independently of the release. Copy the two scripts of this folder to the host, then:

```bash
sudo bash preserve-logs.sh
```

It writes a root-only directory under `/var/backups`, prints file names, line counts and a checksum of the checksum
list (note it down), and changes nothing else. The copies hold personal data and bearer links: keep them on the host,
share none of them, and decide a deletion date once the assessment is closed.

```bash
sudo python3 -I analyze-access-log.py /var/backups/sec01hf-evidence-<timestamp>
```

It prints counts, client addresses and file:line references only.

## 2. What the logs can establish

| Source | Records | Cannot show |
|---|---|---|
| nginx access log | time, address, method, path, status, size, browser | cookies or user id: **which identity a request claimed is not recorded** |
| Auth audit table and log | which account signed in, when | the browser's address (sign-in is made by the application) |
| Application journal | errors only | successful page reads |
| Gateway and database logs | calls made by the application, errors | the browser, or the person behind a call |

Leads the script reports:

- **A, redirect with a body** on a `/lohn…` page read: a signed-in account without Lohn membership asked for a Lohn
  page. That alone is not misuse. Measured on a local build of the old release, uncompressed:

  | Request | Redirect body |
  |---|---|
  | no session | 11 B |
  | Office sign-in, cookie unchanged | 8.1–9.9 kB |
  | Office sign-in, edited cookie: dashboard, archive, Belehrungen, list | 13–14 kB |
  | Office sign-in, edited cookie: applicant page | 40–61 kB |

  Production sizes differ with data volume and web server compression. Treat clearly larger redirects, above all on
  applicant pages, as the strongest signal, and compare them with the smaller ones in the same log.
- **B, successful Lohn response to an address that only signed in to Office.**
- **C, applicant page of a branch that no account signed in from that address belongs to.** An honest full page load of
  this kind is answered 404; in-application navigation is answered 200 even then, and likewise an Office account's
  redirected navigation under B. Check stale links and moved applicants.

Limits, to be stated in any conclusion:

- A Lohn user who swapped to another branch and only viewed dashboard, lists or archive list leaves requests identical
  to honest ones. **This main variant cannot be detected from these logs** unless an applicant page was opened.
- In-application navigation is answered 200 even when it redirects, so A only sees full page loads.
- Offices sharing one public address hide B and C. A branch change of an applicant can cause a false C.
- Addresses are linked to accounts by matching successful sign-in requests (303) to auth audit entries within five
  seconds; unlinked requests are not assessable. If the audit table is empty, the script warns and B and C do not run.
- Memberships and applicant branches are today's values: removed or moved accounts and applicants can mislead.
- Only the retained log window is covered. Check it in the script's first output line and the nginx rotation setting.
- Therefore: findings are leads for manual review; **no findings does not show that nothing was accessed.**
- If the nginx configuration uses a log format the script does not understand, it says so; adapt it before concluding.

Tell the data protection officer now that the defect existed, and again after the analysis. Whether it must be
notified is the controller's decision.

## 3. Release

`M` is the merge commit of the pull request; CI on `main` must be green for it. Stop at any unexpected output.

Preflight (read only): expect commit `dd4ac97…`, no local changes, `active`, ample free space.

```bash
cd /home/cedric/powerpeople-onboarding && git rev-parse HEAD && git --no-optional-locks status --porcelain | head -n 20 && systemctl is-active powerpeople-onboarding.service && cat .next/BUILD_ID && echo && df -h "$HOME" | tail -n 1 && du -sh node_modules
```

Timer snapshot (read only): expect `powerpeople-zvoove-discovery.timer enabled active` and the final `OK`.

```bash
for u in $(systemctl list-unit-files 'powerpeople-*.timer' --no-legend | awk '{print $1}'); do echo "$u $(systemctl is-enabled "$u") $(systemctl is-active "$u")"; done | tee ~/sec01hf-timers.before; bash /home/cedric/powerpeople-onboarding/deploy/systemd/verify-zvoove-timers.sh
```

Build beside the running application. Replace `<M>`. Expect `BUILD OK`.

```bash
(
set -euo pipefail
M=<M>
APP=/home/cedric/powerpeople-onboarding
B="$HOME/pp-build-sec01hf"
cd "$APP"
git fetch origin
git diff --quiet HEAD "$M" -- package.json package-lock.json next.config.ts supabase deploy
test ! -e "$B"
mkdir -m 700 "$B"
git archive "$M" | tar -x -C "$B"
for f in .env .env.local .env.production .env.production.local; do if [ -f "$f" ]; then cp -p "$f" "$B/$f"; fi; done
cp -a node_modules "$B/node_modules"
cd "$B"
npm run build
test -s .next/BUILD_ID
test "$(find .next -type l -lname "$B*" | wc -l)" -eq 0
echo "BUILD OK $(cat .next/BUILD_ID)"
)
```

Switch and restart. The previous build is kept.

```bash
sudo -v && (
set -euo pipefail
M=<M>
cd /home/cedric/powerpeople-onboarding
B="$HOME/pp-build-sec01hf"
P="$HOME/pp-next-before-sec01hf"
test -s "$B/.next/BUILD_ID"
test ! -e "$P"
git checkout --detach "$M"
date '+%Y-%m-%d %H:%M:%S' > ~/sec01hf.restarted
mv .next "$P"
mv "$B/.next" .next
sudo systemctl restart powerpeople-onboarding.service
echo "SWITCHED to $(cat .next/BUILD_ID)"
)
```

```bash
sleep 10; systemctl is-active powerpeople-onboarding.service; for p in /start /office/login /lohn/login; do curl -s -o /dev/null -w "$p %{http_code}\n" --max-time 30 "http://127.0.0.1:3000$p"; done
```

Expect `active` and `200` three times. Then timers:

```bash
for u in $(systemctl list-unit-files 'powerpeople-*.timer' --no-legend | awk '{print $1}'); do echo "$u $(systemctl is-enabled "$u") $(systemctl is-active "$u")"; done | diff ~/sec01hf-timers.before - && echo 'TIMERS UNCHANGED'; bash /home/cedric/powerpeople-onboarding/deploy/systemd/verify-zvoove-timers.sh; sleep 30; systemctl show -p Result -p ExecMainExitTimestamp powerpeople-zvoove-discovery.service; systemctl list-units --failed 'powerpeople-*' --no-legend
```

Expect `TIMERS UNCHANGED`, `OK`, `Result=success` after the restart and no failed unit. Never call job routes by hand.

## 4. Checks after the release

In the browser, reading only: a Lohn account signs in and opens the dashboard, a list, one applicant, the archive and
Belehrungen; an Office account stays signed in to Office and is sent to the Lohn sign-in on `/lohn`.

Remove the build copy (it holds the environment file), then count the two new signals after a working day:

```bash
rm -rf ~/pp-build-sec01hf
```

```bash
sudo journalctl -q -u powerpeople-onboarding.service --since "$(cat ~/sec01hf.restarted)" --no-pager | awk '/Lohn session rejected/{r++} /Lohn session check failed/{f++} END{print "rejected="r+0, "check_failed="f+0}'
```

`rejected` should be 0: any hit means an altered cookie reached the application. Preserve the logs again and examine
the time and address. `check_failed` counts sessions the Auth server did not accept or could not be asked about.

## Rollback

Restoring the previous build **reopens the defect**. Use it only if Lohn or the application does not work; a fix
forward is preferred.

```bash
sudo -v && (
set -euo pipefail
cd /home/cedric/powerpeople-onboarding
P="$HOME/pp-next-before-sec01hf"
test -s "$P/BUILD_ID"
git checkout --detach dd4ac97a336193a6200062591408b2c71f73fb93
mv .next "$HOME/pp-next-failed-sec01hf"
mv "$P" .next
sudo systemctl restart powerpeople-onboarding.service
echo "ROLLED BACK to $(cat .next/BUILD_ID)"
)
```
