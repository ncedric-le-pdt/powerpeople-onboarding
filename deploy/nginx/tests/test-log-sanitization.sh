#!/usr/bin/env bash
# Local proof that pp_safe never writes tokens. Needs Docker; touches nothing on the host except
# a temp directory. Uses obviously fake tokens. Usage: deploy/nginx/tests/test-log-sanitization.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="${NGINX_TEST_IMAGE:-nginx:stable-alpine}"
WORK="$(mktemp -d)"
trap 'docker rm -f pp-nginx-logtest >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
mkdir -p "$WORK/conf.d" "$WORK/logs" "$WORK/html"
chmod 777 "$WORK/logs"
cp "$HERE/conf.d/pp-safe-access-log.conf" "$WORK/conf.d/"
echo ok > "$WORK/html/index.html"

# Same layout as Ubuntu: global combined log, conf.d first, then the server blocks.
cat > "$WORK/nginx.conf" <<'CONF'
worker_processes 1;
pid /tmp/nginx.pid;
events {}
http {
  access_log /logs/global-access.log;
  error_log /logs/global-error.log;
  include /etc/nginx/conf.d/*.conf;
  # dead upstream => the error log gets a "request:" line
  server {
    listen 8081;
    server_name test.invalid;
    access_log /logs/pp-access.log pp_safe;
    error_log /logs/pp-error.log error;
    location / {
      proxy_pass http://127.0.0.1:9;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $remote_addr;
    }
    location = /ok { root /html; try_files /index.html =404; }
  }
  server {            # certbot-style http->https redirect also needs the safe log
    listen 8082;
    server_name test.invalid;
    access_log /logs/pp-access.log pp_safe;
    return 301 https://$host$request_uri;
  }
}
CONF

docker run -d --name pp-nginx-logtest -p 18081:8081 -p 18082:8082 \
  -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" -v "$WORK/conf.d:/etc/nginx/conf.d:ro" \
  -v "$WORK/logs:/logs" -v "$WORK/html:/html:ro" "$IMAGE" >/dev/null
docker exec pp-nginx-logtest nginx -t
sleep 1

FAKE=FAKE-TOKEN-0000-NOT-A-SECRET
for url in \
  "/belehrungen/start/$FAKE" \
  "/onboarding/recover/$FAKE" \
  "/onboarding/00000000-0000-4000-8000-000000000000/review?x=$FAKE" \
  "/storage/v1/object/upload/sign/applicant-documents/a/b?token=$FAKE" \
  "/start?token=$FAKE" \
  "/some/unknown/$FAKE?secret=$FAKE" \
  "/%62elehrungen/start/$FAKE" \
  "//belehrungen//start/$FAKE"; do
  curl -s -o /dev/null -H "Referer: https://x.invalid/ref/$FAKE" -A "UA-$FAKE" "http://127.0.0.1:18081$url" || true
  curl -s -o /dev/null "http://127.0.0.1:18082$url" || true
done
curl -s -o /dev/null "http://127.0.0.1:18081/ok"
sleep 1

echo "--- pp-access.log (what the hardened server blocks write)"
cat "$WORK/logs/pp-access.log"
echo "--- checks"
if grep -q "FAKE-TOKEN" "$WORK/logs/pp-access.log"; then echo "FAIL: token in pp-access.log"; exit 1; fi
echo "PASS: no token, query string, referer or user agent in pp-access.log"
if grep -q "FAKE-TOKEN" "$WORK/logs/pp-error.log"; then
  echo "NOTE (expected): error log contains request lines with the token - see README, section Error log"
fi
if grep -q "FAKE-TOKEN" "$WORK/logs/global-access.log" 2>/dev/null; then
  echo "NOTE: global-access.log (default combined format) would contain it - hence the access_log line in every server block"
fi
for cat in belehrungen_start onboarding_recover onboarding storage_signed start other; do
  grep -q "\"GET $cat\"" "$WORK/logs/pp-access.log" || { echo "FAIL: category $cat missing"; exit 1; }
done
echo "PASS: all route categories present"
