#!/usr/bin/env bash
# Linux compatibility check for the updated Next.js and sharp. Changes nothing
# outside a temporary directory.
#
#   scripts/sec-01-v3/linux-compat-check.sh --docker node:24-bookworm   # any image, from a dev machine
#   scripts/sec-01-v3/linux-compat-check.sh --host                      # on the production server
#
# --docker: copies the repo (without node_modules/.next) into the container, runs
#   `npm ci`, the sharp smoke test, then the upload/export unit tests on Linux.
# --host:   prints glibc, libc type, CPU and Node, installs ONLY the locked sharp
#   version into a temp directory (needs registry access, no root, never touches
#   the deployed application), runs the sharp smoke test, and removes the directory.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"

case "${1:-}" in
  --docker)
    image="${2:?usage: --docker <image>}"
    exec docker run --rm -v "$repo:/src:ro" "$image" bash -ec '
      echo "== $(. /etc/os-release; echo "$PRETTY_NAME") | glibc $(ldd --version | head -1 | grep -oE "[0-9]+\.[0-9]+$") | $(uname -m)"
      mkdir /work && cd /work
      tar -C /src --exclude=node_modules --exclude=.next --exclude=.git -cf - . | tar -xf -
      npm ci --no-audit --no-fund --loglevel=error
      node scripts/sec-01-v3/sharp-smoke.mjs
      npx vitest run tests/unit/uploads tests/unit/zvoove/outbound tests/unit/office/export-zip-safety.test.ts tests/unit/sec-01-v3-scan.test.ts --reporter=dot
    '
    ;;
  --host)
    echo "== $(. /etc/os-release; echo "$PRETTY_NAME") | $(uname -m)"
    ldd --version | head -1
    if ldd --version 2>&1 | grep -qi musl; then echo "FAIL musl libc: use the linuxmusl sharp build"; exit 1; fi
    glibc="$(ldd --version | head -1 | grep -oE '[0-9]+\.[0-9]+$')"
    awk -v v="$glibc" 'BEGIN { split(v, a, "."); exit !((a[1] > 2) || (a[1] == 2 && a[2] >= 28)) }' \
      || { echo "FAIL glibc $glibc is older than 2.28 (sharp 0.35 needs >= 2.28)"; exit 1; }
    node --version
    version="$(node -p "require('$repo/package-lock.json').packages['node_modules/sharp'].version")"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    cd "$tmp"
    npm init -y >/dev/null
    npm install --no-audit --no-fund --loglevel=error "sharp@$version"
    node "$repo/scripts/sec-01-v3/sharp-smoke.mjs"
    ;;
  *)
    echo "usage: $0 --docker <image> | --host" >&2
    exit 2
    ;;
esac
