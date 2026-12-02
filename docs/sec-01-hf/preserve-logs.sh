#!/usr/bin/env bash
# SEC-01-HF evidence preservation. Run on the production host as root, BEFORE deploying the fix:
#     sudo bash preserve-logs.sh
# Reads logs and the database (read-only) and writes copies into a new root-only directory. It changes no service,
# configuration or timer. It prints file names, line counts and checksums only. The copies contain personal data,
# staff IP addresses and bearer links, so they stay on the host, readable by root.
set -euo pipefail
umask 077
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }

# Do not fill the production disk: the logs are copied compressed, but need headroom.
free_kb="$(df -Pk /var/backups | awk 'NR==2{print $4}')"
need_kb="$(( $(du -sk /var/log/nginx | cut -f1) + 2097152 ))"
[ "$free_kb" -gt "$need_kb" ] || { echo "not enough free space in /var/backups: ${free_kb} KB free, ${need_kb} KB wanted" >&2; exit 1; }

DIR="/var/backups/sec01hf-evidence-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -m 700 "$DIR"
mkdir "$DIR/nginx" "$DIR/logs" "$DIR/db"

# 1. Web server logs, including rotated ones, with their timestamps. These rotate away first.
cp -a /var/log/nginx/. "$DIR/nginx/"
nginx -T > "$DIR/nginx-config.txt" 2>/dev/null || echo "WARNING: nginx -T failed"  # configuration only, no key files

# 2. Application and Supabase logs. Container logs disappear when a container is recreated.
journalctl -u powerpeople-onboarding.service --no-pager -o short-iso | gzip > "$DIR/logs/app-journal.log.gz"
for c in supabase-auth supabase-kong supabase-db; do
  docker logs --timestamps "$c" 2>&1 | gzip > "$DIR/logs/$c.log.gz" || echo "WARNING: no logs from $c"
done

# 3. Database facts needed to read the logs: ids, branches, sign-in times, staff IP addresses and browser strings.
#    No names, e-mail addresses, tokens or other applicant details.
sql() { docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60s' supabase-db \
  psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 -c "copy ($1) to stdout with (format csv, header)"; }
sql "select id, branch, created_at from public.lohn_users" > "$DIR/db/lohn-users.csv"
sql "select id, role, branch, deactivated_at from public.office_users" > "$DIR/db/office-users.csv"
sql "select applicant_id, branch from public.applicant_profiles" > "$DIR/db/applicant-branches.csv"
sql "select created_at, payload->>'actor_id' as user_id, payload->>'action' as action, ip_address from auth.audit_log_entries order by created_at" > "$DIR/db/auth-audit.csv"
sql "select user_id, created_at, refreshed_at, ip, user_agent from auth.sessions order by created_at" > "$DIR/db/auth-sessions.csv"

(cd "$DIR" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
echo "Evidence directory: $DIR"
(cd "$DIR" && for f in logs/*.gz db/*.csv; do printf '%8s lines  %s\n' "$(gzip -cdf "$f" | wc -l)" "$f"; done; ls nginx)
sha256sum "$DIR/SHA256SUMS"
