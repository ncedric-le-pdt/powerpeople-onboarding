# nginx access-log hardening (token-safe logs)

Applies to `bewerberbogen.power-people.eu` (Ubuntu, nginx in front of Next.js on `127.0.0.1:3000`
and Supabase on `127.0.0.1:8000`).

## Problem

No custom `log_format` exists, so nginx uses `combined`, which writes the full request line
(`$request`: path **and query string**), `$http_referer` and `$http_user_agent` to
`/var/log/nginx/access.log`, kept 14 days. That includes:

| Route | Secret in the URL |
|---|---|
| `/belehrungen/start/<token>` | employee invitation token |
| `/onboarding/recover/<token>` | recovery-link token |
| `/onboarding/<resume id>/...` | public session id (not sufficient alone: the cookie is also required) |
| `/storage/v1/object/...?token=<jwt>` | signed Storage upload/download URL |
| any `?token=` / `?secret=` | query-string secrets |

The `:80` redirect block (`return 301 https://$host$request_uri`, written by certbot) logs the same
URLs before redirecting, so it must be covered too. Internal timer routes (`/api/internal/...`) go
over loopback, not through nginx.

## Design

`conf.d/pp-safe-access-log.conf` defines the `pp_safe` format. It is an **allowlist**: the URI is
never logged. Only the first path segment is logged, and only if it is one of
`belehrungen, onboarding, office, lohn, start, api, storage, _next`; three token routes get their own
category (`belehrungen_start`, `onboarding_recover`, `storage_signed`); anything else is `other`.
Nothing after the first segment, no query string, no Referer, no User-Agent.

Line format (example, synthetic):

```
203.0.113.7 [2026-10-15T13:59:52+02:00] "GET belehrungen_start" 200 5120 0.012
```

Kept: client IP, timestamp, method, route category, status, response bytes, duration.
`tests/test-log-sanitization.sh` proves it with fake tokens in a throwaway container.

## Error log

The error log is **not** covered by a log format. Errors such as `connect() failed ... upstream`
write `request: "GET /belehrungen/start/<token> HTTP/1.1"` (the test script shows this). Options:

1. (default of this change) Leave `error_log` as is. Entries appear only on upstream failures. The
   files are `root:adm 0640`; restrict `adm` membership (below).
2. Per-vhost `error_log /var/log/nginx/pp-error.log crit;` removes these lines but also hides
   upstream connect/timeout diagnostics. 502/504 would still show in the access log with route,
   status and duration. **Needs your decision**; not enabled here.

## What must be verified on production first

Run before changing anything (read-only):

```bash
# 1. Is nginx the outermost hop? remote_addr should be real visitor IPs, not a proxy/CDN range.
sudo awk '{print $1}' /var/log/nginx/access.log | sort | uniq -c | sort -rn | head -5
# 2. Anything in front of nginx? (cloud load balancer / CDN / second proxy)
sudo ss -tn state established '( sport = :443 )' | awk 'NR>1{print $4}' | sed 's/:[0-9]*$//' | sort | uniq -c | sort -rn | head
# 3. conf.d is included in the http context, before sites-enabled
sudo nginx -T 2>/dev/null | grep -nE 'include /etc/nginx/(conf.d|sites-enabled)'
# 4. Current server blocks for the host (both :80 and :443 must get the access_log line)
sudo nginx -T 2>/dev/null | grep -nE 'server_name|listen|access_log|error_log'
# 5. Package logrotate covers /var/log/nginx/*.log (a new pp-access.log is then rotated daily, 14)
cat /etc/logrotate.d/nginx
```

Expected: (1)/(2) show public client addresses from many sources and no single proxy address
dominating; if one address dominates, a proxy sits in front and `X-Real-IP` would be that proxy -
stop and see "X-Forwarded-For" below.

## Install (when approved)

```bash
cd /home/cedric/powerpeople-onboarding            # after git pull of the merged change
sudo cp /etc/nginx/sites-enabled/<site> /root/nginx-site.backup-$(date +%F)   # rollback copy
sudo cp deploy/nginx/conf.d/pp-safe-access-log.conf /etc/nginx/conf.d/
```

In the site file (find it with check 4), add exactly this line inside **each** `server { ... }` block
for `bewerberbogen.power-people.eu` - the `:443` block and the certbot `:80` redirect block:

```nginx
    access_log /var/log/nginx/pp-access.log pp_safe;
```

A server-level `access_log` replaces the inherited global one for that server, so the token-bearing
default log stops being written for this host. Other hosts keep the global log (they carry none of
these routes).

Validate, then reload gracefully (no dropped connections, no restart):

```bash
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl status nginx --no-pager | head -5
```

## Functional verification

Use a deliberately fake token, never a real one:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://bewerberbogen.power-people.eu/belehrungen/start/PPTEST-FAKE-0001?x=PPTEST-FAKE-0002
sudo tail -n 3 /var/log/nginx/pp-access.log                       # expect "GET belehrungen_start"
sudo grep -c 'PPTEST-FAKE' /var/log/nginx/pp-access.log           # expect 0
curl -sI https://bewerberbogen.power-people.eu/ | head -1         # app still serves
curl -s -o /dev/null -w '%{http_code}\n' http://bewerberbogen.power-people.eu/   # 301 to https
sudo certbot renew --dry-run                                       # certbot still works
```

Also do one real upload and one document download through the UI (Storage proxy), and a page
load with browser devtools open to confirm no WebSocket/upgrade errors. Logging changes do not
touch proxying, headers or TLS.

## Rollback

```bash
sudo rm /etc/nginx/conf.d/pp-safe-access-log.conf
sudo cp /root/nginx-site.backup-<date> /etc/nginx/sites-enabled/<site>
sudo nginx -t && sudo systemctl reload nginx
```

(The site backup must be restored together with the removal, otherwise `access_log ... pp_safe`
refers to an unknown format and `nginx -t` fails - which is the safe failure: nothing is reloaded.)

## X-Forwarded-For

Current: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` appends to whatever the
client sent, so the **leftmost value is attacker-controlled**. Replacing it with `$remote_addr`
(overwrite instead of append) is correct **if and only if nginx is the outermost proxy** (checks 1
and 2). Then `X-Forwarded-For` and `X-Real-IP` both carry the real peer address and a forged header
can no longer reach the application. If a CDN/load balancer sits in front, `$remote_addr` is that
device; the correct fix is then `set_real_ip_from <its ranges>; real_ip_header <its header>;` and
only then `X-Real-IP $remote_addr`. This change does **not** touch the proxy headers; the
application must never read the leftmost `X-Forwarded-For` (the planned IP evidence uses
`X-Real-IP` only, and only after this verification). Making the one-line change is a separate,
approved step: edit both `location` blocks, `nginx -t`, reload.

## Existing logs are NOT cleaned by this change

The new format applies from the reload on. `access.log`, `access.log.1` and the compressed
`access.log.2.gz ... .14.gz` still contain full URLs and tokens for up to 14 days. Recommendations
(owner decisions; deleting logs is irreversible):

```bash
ls -l /var/log/nginx/                                  # expect root:adm, mode 0640
getent group adm                                       # who can read them; remove anyone who does not need to
sudo find /var/log/nginx -name 'access.log*' -mtime +0 -ls
```

1. Restrict: keep `adm` membership minimal; confirm `0640 root:adm` and `/var/log/nginx` is `0750`.
2. Shorten: after the reload, historical `access.log*` of this host are no longer needed for
   operations. If no investigation requires them, rotate once (`sudo logrotate -f /etc/logrotate.d/nginx`)
   and delete the rotated files once their content is no longer needed.
3. Tokens that may sit in old logs: invitation and recovery tokens should be single use or expiring;
   confirm with the owner whether any still-valid token should be re-issued.
4. Backups/snapshots of the server may contain the old logs too.

## Other hardening noted, not changed here

- Add `Referrer-Policy: same-origin` (nginx or Next.js) so a token page never sends its URL as a
  Referer to another origin.
- `/api/internal/*` is never proxied; keep it that way.
